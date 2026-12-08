import { describe, expect, test } from "bun:test";
import {
  buildLaunchAgentPlist,
  parseLaunchctlPrint,
  parsePlistEndpoint,
} from "../src/service";

describe("LaunchAgent service helpers", () => {
  test("buildLaunchAgentPlist produces valid XML with escaped values", () => {
    const xml = buildLaunchAgentPlist({
      label: "com.copilot-proxy.agent",
      programArguments: [
        "/Users/test/.bun/bin/bun",
        "/Users/test/copilot-proxy/src/main.ts",
        "serve",
        "--quiet",
        "--host",
        "127.0.0.1",
        "--port",
        "4141",
      ],
      workingDirectory: "/Users/test/copilot-proxy",
      stdoutPath: "/Users/test/.config/copilot-proxy/launchd.log",
      stderrPath: "/Users/test/.config/copilot-proxy/launchd.log",
      environment: {
        HOME: "/Users/test",
        HTTP_PROXY: "http://127.0.0.1:7890?a=1&b=2",
      },
    });

    expect(xml).toContain("<string>com.copilot-proxy.agent</string>");
    expect(xml).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(xml).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(xml).toContain("<string>http://127.0.0.1:7890?a=1&amp;b=2</string>");
    expect(parsePlistEndpoint(xml)).toEqual({ host: "127.0.0.1", port: 4141 });
  });

  test("parsePlistEndpoint extracts custom host and port", () => {
    const xml = buildLaunchAgentPlist({
      programArguments: ["/usr/local/bin/copilot-proxy", "serve", "--host", "0.0.0.0", "--port", "5252"],
      workingDirectory: "/tmp",
      stdoutPath: "/tmp/out.log",
      stderrPath: "/tmp/err.log",
    });

    expect(parsePlistEndpoint(xml)).toEqual({ host: "0.0.0.0", port: 5252 });
  });

  test("parseLaunchctlPrint parses running state and pid", () => {
    const sample = `
gui/501/com.copilot-proxy.agent = {
\tactive count = 1
\tstate = running
\tpid = 12345
\tlast exit code = 0
}
`;
    expect(parseLaunchctlPrint(sample)).toEqual({
      loaded: true,
      running: true,
      pid: 12345,
      lastExitCode: 0,
      state: "running",
    });
  });

  test("parseLaunchctlPrint parses non-running state", () => {
    const sample = `
gui/501/com.copilot-proxy.agent = {
\tactive count = 0
\tstate = not running
\tlast exit code = 1
}
`;
    expect(parseLaunchctlPrint(sample)).toEqual({
      loaded: true,
      running: false,
      pid: undefined,
      lastExitCode: 1,
      state: "not running",
    });
  });
});
