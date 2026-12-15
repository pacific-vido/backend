import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
const extra = process.argv[3];

if (mode === 'ok') {
  process.stdout.write('stdout-ok');
  process.stderr.write('stderr-ok');
  process.exit(0);
}

if (mode === 'fail') {
  process.stderr.write('boom');
  process.exit(3);
}

if (mode === 'sleep') {
  setInterval(() => undefined, 1_000);
}

if (mode === 'spam') {
  const chunk = Buffer.alloc(16 * 1024, 0x61);
  const writes = Number(extra ?? 32);
  let sent = 0;
  const write = () => {
    while (sent < writes) {
      const ok = process.stdout.write(chunk);
      sent += 1;
      if (!ok) {
        process.stdout.once('drain', write);
        return;
      }
    }
    process.exit(0);
  };
  write();
}

if (mode === 'env') {
  process.stdout.write(Object.keys(process.env).sort().join('\n'));
  process.exit(0);
}

if (mode === 'tree') {
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [script, 'sleep'], {
    shell: false,
    stdio: 'ignore',
    windowsHide: true,
  });
  writeFileSync('grandchild.pid', String(child.pid));
  setInterval(() => undefined, 1_000);
}
