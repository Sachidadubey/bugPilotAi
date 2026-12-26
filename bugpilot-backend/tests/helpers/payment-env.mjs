// Imported FIRST by the payment tests. ES modules evaluate imports in order, so this runs before
// logger.js and the payment modules read their environment. NODE_ENV=production keeps the logger off
// its file transport, so the tests never write logs/app.log.
process.env.NODE_ENV = "production";
