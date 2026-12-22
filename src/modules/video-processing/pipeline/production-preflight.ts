import { INFRASTRUCTURE_MIN_FREE_BYTES } from '../worker.constants.js';

export interface PreflightPostgresFacts {
  connected: boolean;
  migrationsOk: boolean;
  failedMigrations: number;
  uploadSessionsTable: boolean;
  processingJobsTable: boolean;
  triggersOk: boolean;
  constraintsOk: boolean;
  videosByStatus: Readonly<Record<string, number>>;
  jobsByStatus: Readonly<Record<string, number>>;
  activeUploadSessions: number;
  runningJobs: number;
  pendingJobs: number;
  pendingOutsideCanary: number | null;
  pendingDue: number;
  pendingFuture: number;
  pendingUnexpected: number;
  activeUploadsOutsideCanary: number | null;
}

export interface PreflightFacts {
  target: 'match' | 'missing' | 'local' | 'public' | 'incomplete' | 'mismatch';
  railway: 'match' | 'mismatch';
  bucket: 'prod' | 'dev' | 'other' | 'missing';
  r2Complete: boolean;
  r2Head: 'skipped' | 'ok' | 'denied';
  release: 'closed' | 'open';
  queue: 'off' | 'on' | 'invalid';
  pipeline: 'off' | 'on' | 'invalid';
  orphan: 'off' | 'on' | 'invalid';
  scope: 'unset' | 'canary' | 'all' | 'invalid';
  authorized: boolean;
  processingRequested: boolean;
  uploads: 'off' | 'canary' | 'enabled' | 'open';
  ffmpeg: boolean;
  ffprobe: boolean;
  diskBytes: number | null;
  leaseSeconds: number;
  heartbeatSeconds: number;
  concurrency: number;
  postgres: PreflightPostgresFacts | null;
}

export interface PreflightReport {
  exitCode: number;
  lines: string[];
}

/**
 * Decides the read-only preflight result. It does not connect, print URLs,
 * or include emails. A closed release with the queue off is not a failure.
 */
export function assessProductionPreflight(facts: PreflightFacts): PreflightReport {
  const lines = [
    `database-target=${facts.target}`,
    `railway=${facts.railway}`,
    `bucket=${facts.bucket}`,
    `r2-configured=${facts.r2Complete}`,
    `r2-head=${facts.r2Head}`,
    `release=${facts.release}`,
    `queue=${facts.queue}`,
    `pipeline=${facts.pipeline}`,
    `orphan-sweep=${facts.orphan}`,
    `processing-scope=${facts.scope}`,
    `processing-authorized=${facts.authorized}`,
    `uploads=${facts.uploads}`,
    `ffmpeg=${facts.ffmpeg}`,
    `ffprobe=${facts.ffprobe}`,
    `disk-bytes=${facts.diskBytes === null ? 'unreadable' : String(facts.diskBytes)}`,
    `lease-seconds=${facts.leaseSeconds}`,
    `heartbeat-seconds=${facts.heartbeatSeconds}`,
    `concurrency=${facts.concurrency}`,
  ];
  const critical: string[] = [];
  if (facts.target !== 'match') {
    critical.push('database-target');
  }
  if (facts.railway !== 'match') {
    critical.push('railway');
  }
  if (facts.bucket !== 'prod' || !facts.r2Complete) {
    critical.push('r2-configuration');
  }
  if (facts.r2Head !== 'ok') {
    critical.push('r2-head');
  }
  if (!facts.ffmpeg || !facts.ffprobe) {
    critical.push('ffmpeg');
  }
  if (facts.diskBytes === null || facts.diskBytes < INFRASTRUCTURE_MIN_FREE_BYTES) {
    critical.push('disk');
  }
  if (facts.leaseSeconds < 30 || facts.leaseSeconds > 600 || facts.heartbeatSeconds < 5 || facts.heartbeatSeconds >= facts.leaseSeconds) {
    critical.push('lease');
  }
  if (facts.concurrency !== 1) {
    critical.push('concurrency');
  }
  if (facts.orphan !== 'off') {
    critical.push('orphan-sweep');
  }
  if (facts.scope === 'invalid' || (facts.queue === 'on' && facts.scope === 'unset')) {
    critical.push('scope');
  }
  if (facts.queue === 'invalid' || facts.pipeline === 'invalid') critical.push('flags');
  if (facts.processingRequested || facts.queue === 'on' || facts.pipeline === 'on') {
    if (!facts.authorized || facts.queue !== 'on' || facts.pipeline !== 'on') critical.push('authorization');
  }
  if (facts.queue === 'on' && facts.release !== 'open') {
    critical.push('release');
  }
  if (facts.pipeline === 'on' && facts.queue !== 'on') {
    critical.push('pipeline');
  }
  if (facts.postgres === null || !facts.postgres.connected) {
    critical.push('postgres');
  } else {
    const postgres = facts.postgres;
    lines.push(`migrations=${postgres.migrationsOk ? 'ok' : 'missing'}`);
    lines.push(`failed-migrations=${postgres.failedMigrations}`);
    lines.push(`table-video-upload-sessions=${postgres.uploadSessionsTable}`);
    lines.push(`table-video-processing-jobs=${postgres.processingJobsTable}`);
    lines.push(`triggers=${postgres.triggersOk ? 'ok' : 'missing'}`);
    lines.push(`constraints=${postgres.constraintsOk ? 'ok' : 'missing'}`);
    for (const [status, count] of Object.entries(postgres.videosByStatus)) {
      lines.push(`videos-${status}=${count}`);
    }
    for (const [status, count] of Object.entries(postgres.jobsByStatus)) {
      lines.push(`jobs-${status}=${count}`);
    }
    lines.push(`upload-sessions-active=${postgres.activeUploadSessions}`);
    lines.push(`jobs-running=${postgres.runningJobs}`);
    lines.push(`jobs-pending=${postgres.pendingJobs}`);
    if (
      !postgres.migrationsOk ||
      postgres.failedMigrations > 0 ||
      !postgres.uploadSessionsTable ||
      !postgres.processingJobsTable ||
      !postgres.triggersOk ||
      !postgres.constraintsOk
    ) {
      critical.push('schema');
    }
    if (postgres.runningJobs > 0) {
      critical.push('running-jobs');
    }
    if (facts.scope === 'all') {
      lines.push(`jobs-pending-due=${postgres.pendingDue}`);
      lines.push(`jobs-pending-future=${postgres.pendingFuture}`);
      lines.push(`jobs-pending-unexpected=${postgres.pendingUnexpected}`);
      if (postgres.pendingUnexpected > 0 || postgres.pendingDue + postgres.pendingFuture !== postgres.pendingJobs) critical.push('pending-jobs');
    } else if (postgres.pendingOutsideCanary === null) {
      if (postgres.pendingJobs > 0) {
        critical.push('pending-jobs');
      }
    } else if (postgres.pendingOutsideCanary > 0) {
      lines.push(`jobs-pending-outside-canary=${postgres.pendingOutsideCanary}`);
      critical.push('pending-jobs');
    } else {
      lines.push(`jobs-pending-outside-canary=${postgres.pendingOutsideCanary}`);
    }
    if (postgres.activeUploadsOutsideCanary === null) {
      if (facts.uploads === 'off' && postgres.activeUploadSessions > 0) {
        critical.push('upload-sessions');
      }
    } else if (postgres.activeUploadsOutsideCanary > 0) {
      lines.push(`upload-sessions-outside-canary=${postgres.activeUploadsOutsideCanary}`);
      critical.push('upload-sessions');
    } else {
      lines.push(`upload-sessions-outside-canary=${postgres.activeUploadsOutsideCanary}`);
    }
  }
  lines.push(critical.length === 0 ? 'preflight=ok' : `preflight=fail:${critical.join(',')}`);
  return { exitCode: critical.length === 0 ? 0 : 1, lines };
}

export function redactOperationalText(message: string): string {
  return message
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-database-url]')
    .replace(/smtps?:\/\/\S+/gi, '[redacted-smtp-url]')
    .replace(/https?:\/\/\S*r2\.cloudflarestorage\.com\S*/gi, '[redacted-r2-url]');
}
