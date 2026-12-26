const log = require("../lib/log");

var retries = 3;

function start() {
  log.info("starting with", retries, "retries");
}

module.exports = { start };
