function info(...args) {
  process.stdout.write(args.join(" ") + "\n");
}

module.exports = { info };
