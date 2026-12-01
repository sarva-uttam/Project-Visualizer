// Development launcher: API server on :5174 plus Vite (hot reload) on :5173.
// Production use: `npm start` (single server on :5173).
import { spawn, type ChildProcess } from 'node:child_process';

const children: ChildProcess[] = [
  spawn(process.execPath, ['server/main.ts'], { stdio: 'inherit', env: { ...process.env, PORT: '5174', STATIC_DIR: '' } }),
  spawn('npx', ['vite'], { stdio: 'inherit', env: process.env }),
];

const stop = (): void => {
  for (const child of children) child.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) child.on('exit', (code) => code && code !== 0 && stop());
