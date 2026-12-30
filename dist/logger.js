"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.LOG_LEVELS = void 0;
/** The least serious kind of line that is shown (#56). */
exports.LOG_LEVELS = ["info", "warn", "error"];
/** A saved value nobody recognises must not hide anything. */
function normalizeLogLevel(value) {
    var _a;
    return (_a = exports.LOG_LEVELS.find((level) => level === value)) !== null && _a !== void 0 ? _a : "info";
}
/**
 * Decorates the Homebridge logger to only log debug messages when debug mode
 * is enabled, and to hold back what the user asked not to see.
 *
 * A line below the chosen level goes out as a debug line instead of being
 * dropped, so Homebridge's own debug setting still brings it back when a
 * problem has to be looked into. Debug mode shows everything as it is.
 */
class RoborockPlatformLogger {
    constructor(logger, debugMode, logLevel) {
        this.logger = logger;
        this.debugMode = debugMode;
        this.shown = debugMode ? "info" : normalizeLogLevel(logLevel);
    }
    write(level, messages) {
        const show = exports.LOG_LEVELS.indexOf(level) >= exports.LOG_LEVELS.indexOf(this.shown);
        for (const message of messages) {
            this.logger[show ? level : "debug"](message);
        }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    debug(...messages) {
        if (this.debugMode) {
            for (const message of messages) {
                this.logger.debug(message);
            }
        }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    info(...messages) {
        this.write("info", messages);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    warn(...messages) {
        this.write("warn", messages);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    error(...messages) {
        this.write("error", messages);
    }
}
exports.default = RoborockPlatformLogger;
//# sourceMappingURL=logger.js.map