function log(level, event, fields = {}) {
  const record = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  const line = JSON.stringify(record);

  if (level === "error" || level === "fatal") {
    console.error(line);
  } else {
    console.log(line);
  }
}

module.exports = { log };
