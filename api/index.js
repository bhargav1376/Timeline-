const { createAppHandler } = require('../server/index');

let cachedHandler = null;

module.exports = async function vercelHandler(req, res) {
  if (!cachedHandler) {
    const app = createAppHandler({ writeOutputFiles: false });
    cachedHandler = app.handler;
  }
  return cachedHandler(req, res);
};
