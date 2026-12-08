/** An error whose message is safe to show to the person (and to the model). Raw provider responses never become messages. */
export class PluginError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'PluginError'; this.code = code; this.status = status; }
}
