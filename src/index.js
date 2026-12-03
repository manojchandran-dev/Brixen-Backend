const { PORT } = require('./config');
const app = require('./app');
const pushNotifications = require('./modules/notifications/push/service');
const announcements = require('./modules/notifications/announcements/service');
const { warmHealth } = require('./utils/health');
const { syncDefaultModules } = require('./modules/masters/featureModules/defaults');

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  warmHealth(); // so the first dashboard/health request is served from cache
  // New modules (e.g. Purchase Category) show up in Permissions after a deploy.
  syncDefaultModules().catch((err) => console.error('module sync:', err.message));
});

// ponytail: in-process timer, so it pauses while a free Render instance sleeps.
// Move to a cron/worker alongside the FCM sender.
// Every minute while the app is in use (a request in the last 15 minutes),
// else every 30 minutes: each run queries the database, and a run every
// minute around the clock would keep Neon from ever sleeping.
const ACTIVE_MS = 15 * 60_000;
const IDLE_EVERY_MS = 30 * 60_000;
let lastRunAt = 0;
setInterval(() => {
  const now = Date.now();
  if (now - app.locals.lastUsedAt > ACTIVE_MS && now - lastRunAt < IDLE_EVERY_MS) return;
  lastRunAt = now;
  Promise.all([pushNotifications.dispatchDue(), announcements.publishDue()]).catch((err) =>
    console.error('scheduler:', err.message)
  );
}, 60_000).unref();
