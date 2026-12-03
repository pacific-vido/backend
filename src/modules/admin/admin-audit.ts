import { Logger } from '@nestjs/common';

export type AdminAuditEvent =
  | {
      event: 'admin.user.role_changed';
      actorId: string;
      targetUserId: string;
      previousRole: string;
      newRole: string;
      timestamp: string;
    }
  | {
      event: 'admin.user.disabled';
      actorId: string;
      targetUserId: string;
      revokedRefreshCount: number;
      timestamp: string;
    }
  | {
      event: 'admin.user.enabled';
      actorId: string;
      targetUserId: string;
      timestamp: string;
    }
  | {
      event: 'admin.user.change_rejected';
      actorId: string;
      targetUserId: string;
      code: string;
      timestamp: string;
    }
  | {
      event: 'admin.bootstrap.completed';
      targetUserId: string;
      timestamp: string;
    };

/** Operational log only. It is not an authorization source and not an audit table. */
export function logAdminEvent(logger: Logger, event: AdminAuditEvent): void {
  logger.log(JSON.stringify(event));
}
