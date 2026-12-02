const MB = 1024 * 1024;
const GB = 1024 * MB;
const FLOOR = 200 * MB;
const COVERED = new Set(['wsl', 'temp', 'programs', 'npm-cache', 'pnpm', 'pip', 'uv']);

const sum = (rows) => rows.reduce((total, row) => total + row.bytes, 0);
const fileSum = (rows) => rows.reduce((total, row) => total + (row.files || 0), 0);
const rootOf = (abs) => (typeof abs === 'string' && /^[A-Za-z]:/.test(abs) ? abs[0].toUpperCase() : '');

const roomElsewhere = (driveInfo, abs) => {
  const here = rootOf(abs);
  const candidates = driveInfo.filter((drive) => drive.root[0] !== here);
  if (candidates.length === 0) return undefined;
  return candidates.sort((a, b) => b.free - a.free)[0];
};

export function buildPlan({ areas, largestApps, reclaimable, driveInfo, systemDrive = process.env.SystemDrive ?? 'C:' }) {
  const steps = [];
  const byId = new Map(areas.map((area) => [area.id, area]));
  const reachable = reclaimable.filter((row) => row.note !== 'elevation');

  const safe = reachable.filter((row) => row.risk === 'safe' && row.bytes >= FLOOR);
  if (safe.length > 0) {
    steps.push({
      code: 'reclaim-safe',
      bytes: sum(safe),
      files: fileSum(safe),
      ids: safe.map((row) => row.id),
      count: safe.length,
    });
  }

  const caution = reachable.filter((row) => row.risk !== 'safe' && row.bytes >= FLOOR);
  if (caution.length > 0) {
    steps.push({
      code: 'reclaim-caution',
      bytes: sum(caution),
      files: fileSum(caution),
      ids: caution.map((row) => row.id),
      count: caution.length,
    });
  }

  const wsl = byId.get('wsl');
  if (wsl && wsl.bytes >= GB) {
    steps.push({
      code: 'wsl-compact',
      bytes: wsl.bytes,
      vhdx: wsl.first,
      command:
        `wsl --shutdown\n` +
        `diskpart\n` +
        `  select vdisk file="${wsl.first ?? '<path to ext4.vhdx>'}"\n` +
        `  attach vdisk readonly\n` +
        `  compact vdisk\n` +
        `  detach vdisk\n` +
        `  exit`,
    });
  }

  const winsxs = byId.get('winsxs');
  if (winsxs && winsxs.bytes >= GB) {
    steps.push({
      code: 'winsxs-cleanup',
      bytes: winsxs.bytes,
      command: 'Dism.exe /Online /Cleanup-Image /StartComponentCleanup',
    });
  }

  const systemFiles = byId.get('system-files');
  if (systemFiles && systemFiles.bytes >= FLOOR) {
    steps.push({ code: 'hibernate-off', bytes: systemFiles.bytes, command: 'powercfg.exe /hibernate off' });
  }

  const elevated = reclaimable.filter((row) => row.note === 'elevation' && row.bytes >= FLOOR);
  if (elevated.length > 0) {
    steps.push({
      code: 'elevation-clean',
      bytes: sum(elevated),
      files: fileSum(elevated),
      ids: elevated.map((row) => row.id),
      count: elevated.length,
    });
  }

  const apps = largestApps.filter((app) => app.bytes >= GB && !COVERED.has(app.name.toLowerCase())).slice(0, 3);
  for (const app of apps) {
    steps.push({ code: 'app-review', name: app.name, scope: app.scope, bytes: app.bytes });
  }

  const personal = areas.filter((area) => area.group === 'personal' && area.bytes >= 2 * GB).slice(0, 3);
  for (const area of personal) {
    const target = roomElsewhere(driveInfo, area.first);
    if (!target) continue;
    steps.push({
      code: 'move-folder',
      folder: area.label,
      bytes: area.bytes,
      drive: target.root,
      free: target.free,
    });
  }

  const primary = driveInfo.find((drive) => drive.root[0] === systemDrive[0]);
  if (primary && primary.total > 0 && primary.free / primary.total < 0.12) {
    steps.push({ code: 'pressure', drive: primary.root, free: primary.free, total: primary.total });
  }

  const now = sum(steps.filter((step) => step.code === 'reclaim-safe' || step.code === 'reclaim-caution'));
  return { steps, reclaimNow: now };
}
