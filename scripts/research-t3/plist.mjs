import { serverArguments, serviceEnvironment } from "./config.mjs";

export const THROTTLE_INTERVAL = 10;
export const EXIT_TIMEOUT = 30;
// launchd reads Umask as a decimal integer: 63 is octal 077, so the server's logs and data are created owner-only.
export const UMASK = 63;

const escapeXml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const str = (text) => `<string>${escapeXml(text)}</string>`;

export function renderPlist(config, tools, path) {
  const env = serviceEnvironment(config, path);
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(config.label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...serverArguments(config, tools).map((argument) => `    ${str(argument)}`),
    `  </array>`,
    `  <key>WorkingDirectory</key>`,
    `  ${str(config.workspace)}`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(env).flatMap(([name, value]) => [`    <key>${escapeXml(name)}</key>`, `    ${str(value)}`]),
    `  </dict>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <dict>`,
    `    <key>SuccessfulExit</key>`,
    `    <false/>`,
    `  </dict>`,
    `  <key>ThrottleInterval</key>`,
    `  <integer>${THROTTLE_INTERVAL}</integer>`,
    `  <key>ExitTimeOut</key>`,
    `  <integer>${EXIT_TIMEOUT}</integer>`,
    `  <key>Umask</key>`,
    `  <integer>${UMASK}</integer>`,
    `  <key>StandardOutPath</key>`,
    `  ${str(config.stdoutPath)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${str(config.stderrPath)}`,
    `</dict>`,
    `</plist>`,
    ``,
  ];
  return lines.join("\n");
}
