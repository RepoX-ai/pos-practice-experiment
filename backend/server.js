const config = require("./config");
const { openDatabase } = require("./db");
const { createApp } = require("./app");
const { createTelegramService } = require("./telegram/service");
const { createReportService } = require("./telegram/reports");
const db = openDatabase(config.databasePath);
const telegram = createTelegramService({ db, config });
const reports = createReportService({ db, config, telegram });
const app = createApp({ db, config, telegramReports: reports });
const server = app.listen(config.PORT, "127.0.0.1", () => {
  console.log("POS backend listening at http://127.0.0.1:" + config.PORT);
  if (telegram.start()) console.log("Telegram report bot polling enabled.");
  if (reports.start()) console.log("Telegram report scheduler enabled.");
});
async function shutdown() {
  const reportStopping = reports.stop();
  await telegram.stop();
  await reportStopping;
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
