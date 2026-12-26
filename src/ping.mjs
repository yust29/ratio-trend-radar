// Used by start.bat to detect an already-running local dashboard.
const port = Number(process.env.PORT || 8787);
try {
  const res = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
  const json = await res.json();
  process.exit(res.ok && json?.app === 'csqaq-radar' ? 0 : 1);
} catch {
  process.exit(1);
}
