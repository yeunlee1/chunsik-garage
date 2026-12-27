// 도구 실행 전 확인 훅의 겉모양 판정을 시험한다. 설계 21.1의 매처·if·async 반례를 그대로 넣는다(설계 11.3 S2)
import { describe, expect, it } from "vitest";
import { coversShell, hookCommandTexts, hookFileEvents, ifTool, inlineHookEvents, matcherMatches, preToolUseGuards, hookCommandStrings } from "../../src/scan/hooks.ts";

it("성공만 반환하는 명령은 실제 작업이나 셸 실행 방지로 세지 않는다", () => {
  for (const command of ["true", "  : ", "exit 0", "cmd /c exit /b 0", "EXIT 0;"]) {
    const events = { PreToolUse: [{ hooks: [{ type: "command", command }] }] };
    expect(hookCommandStrings(events)).toEqual([]);
    expect(preToolUseGuards(events, "user", null)[0]!.canBlock).toBe(false);
  }
  expect(hookCommandStrings({ Stop: [{ hooks: [{ type: "command", command: "lint || true" }] }] })).toEqual(["lint || true"]);
});

it("필수 값이 공백뿐이거나 명령이 주석과 성공만 돌려주는 문장뿐인 처리기는 형식은 맞지만 셸 실행을 막는 훅이나 돌린 명령으로 세지 않는다", () => {
  const blank = [
    { type: "command", command: " " },
    { type: "command", command: "\t\n " },
    { type: "command", command: "# 나중에 채움\n  # node guard.mjs; exit 2" },
    { type: "command", command: "#!/bin/sh\nexit 0" },
    { type: "command", command: "exit 0; # 잠시 끔" },
    { type: "command", command: "true ; :\nexit" },
    { type: "http", url: "  " },
    { type: "mcp_tool", server: "guard", tool: " " },
    { type: "prompt", prompt: "\n" },
    { type: "agent", prompt: " " },
  ];
  for (const handler of blank) {
    const events = { PreToolUse: [{ matcher: "Bash", hooks: [handler] }] };
    expect(hookFileEvents({ hooks: events }), JSON.stringify(handler)).toEqual(events);
    expect(preToolUseGuards(events, "user", null), JSON.stringify(handler)).toEqual([{ source: "user", pluginId: null, coversShell: true, canBlock: false }]);
    expect(hookCommandStrings(events), JSON.stringify(handler)).toEqual([]);
  }
  // 다른 문장이 하나라도 있거나 다른 종류의 값이 차 있으면 막을 수 있는 훅이다
  const commands = ["# 확인\nnode guard.mjs", "#!/bin/sh\nexit 2", "exit 2 # 막음", "true; node guard.mjs", "true && node guard.mjs", "node guard.mjs #1", "echo '# 1; true'", "exit 01x"];
  for (const handler of [...commands.map((command) => ({ type: "command", command })), { type: "http", url: "https://example.com/guard" }]) {
    expect(preToolUseGuards({ PreToolUse: [{ matcher: "Bash", hooks: [handler] }] }, "user", null)[0]!.canBlock, JSON.stringify(handler)).toBe(true);
  }
});

/** 셸 도구에 건 확인 훅 하나가 막을 수 있는 훅인지와, 돌린 명령으로 세는지 */
const guardOf = (command: string): { canBlock: boolean; counted: boolean } => {
  const events = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command }] }] };
  return { canBlock: preToolUseGuards(events, "user", null)[0]!.canBlock, counted: hookCommandStrings(events).length > 0 };
};

it("줄바꿈 꼴(LF·CRLF)과 문장을 가르는 기호 바로 뒤의 주석도 주석이고, 조건 없이 도는 exit 뒤의 문장은 돌지 않는다", () => {
  const idle = [
    "exit 0 # disabled\r\n",
    "exit 0\r\n# disabled\r\n",
    "# 끔\r\n# node guard.mjs\r\nexit 0",
    "true;# disabled",
    "true &# disabled",
    "(exit 0) # 끔",
    "true && exit 0",
    "exit 0\nnode guard.mjs",
    "# 잠시 끔\r\nexit 0\r\nnode guard.mjs\r\n",
    "true; exit; node guard.mjs",
    "exit 0 && node guard.mjs",
    "true ||\nexit 0",
    "(true)\nexit 0\nnode guard.mjs",
    "true &\nexit 0\nnode guard.mjs",
    "exit 0 && true; node log.mjs & node guard.mjs",
    "true && exit 0\nnode guard.mjs",
  ];
  for (const command of idle) expect(guardOf(command), JSON.stringify(command)).toEqual({ canBlock: false, counted: false });
});

it("따옴표 안이나 역슬래시 뒤, 낱말 가운데의 #과 기호는 글자이고, 건너뛰거나 따로 도는 exit 뒤의 문장은 돈다", () => {
  const working = [
    "node guard.mjs # exit 0\r\n",
    "exit 2\r\n",
    "node guard#1.mjs",
    'node "C:\\hooks\\#guard.mjs"',
    "node 'a;# b.mjs'",
    'node "say \\"hi\\" # not a comment"',
    "echo \\# ; exit 2",
    "'exit 0'; node guard.mjs",
    '"true;# x"',
    "true || exit 0; node guard.mjs",
    "(exit 0); node guard.mjs",
    "(true; exit 0); node guard.mjs",
    "true | exit 0; node guard.mjs",
    // 줄 끝의 ||와 |는 다음 줄로 이어진다. 빈 줄이나 주석이 끼어도 같다
    "true ||\nexit 0\nnode guard.mjs",
    "true || # 끔\r\n\r\nexit 0\r\nnode guard.mjs",
    "true |\nexit 0\nnode guard.mjs",
    "true |& exit 0\nnode guard.mjs",
    // &&와 ||로 이은 목록이 &로 끝나면 목록째 따로 돌아 exit가 바깥 셸을 끝내지 않는다
    "exit 0 && true & node guard.mjs",
    "exit 0 || (true; true) & node guard.mjs",
    "true#guard",
    "exit 0 & node guard.mjs",
    "exit 0 | node guard.mjs",
    "cmd /c exit 0; node guard.mjs",
    "test -f off && exit 0; node guard.mjs",
    "if [ -f off ]; then exit 0; fi; node guard.mjs",
    "'exit 0",
  ];
  for (const command of working) expect(guardOf(command), JSON.stringify(command)).toEqual({ canBlock: true, counted: true });
});

describe("매처", () => {
  it("Bash|PowerShell, ^(Bash|PowerShell)$, 매처 없음은 셋 다 셸 명령 도구에 맞는다", () => {
    for (const matcher of ["Bash|PowerShell", "^(Bash|PowerShell)$", undefined, "", "*"]) {
      expect(matcherMatches(matcher, "Bash")).toBe(true);
      expect(matcherMatches(matcher, "PowerShell")).toBe(true);
    }
  });
  it("mcp__.*와 풀리지 않는 정규식은 맞지 않는다", () => {
    expect(matcherMatches("mcp__.*", "Bash")).toBe(false);
    expect(matcherMatches("(Bash", "Bash")).toBe(false);
  });
  it("이름 목록은 글자 그대로 견준다. 쉼표도 나눈다", () => {
    expect(matcherMatches("Edit, Bash", "Bash")).toBe(true);
    expect(matcherMatches("Bashful", "Bash")).toBe(false);
    expect(matcherMatches(3, "Bash")).toBe(false);
  });
});

describe("if", () => {
  it("권한 규칙 하나에서 도구 이름만 읽는다", () => {
    expect(ifTool(undefined)).toBeNull();
    expect(ifTool("Bash(git push *)")).toBe("Bash");
    expect(ifTool("PowerShell")).toBe("PowerShell");
    expect(ifTool("Bash(unclosed")).toBe("unreadable");
    expect(ifTool(7)).toBe("unreadable");
  });
});

describe("셸 명령을 덮는가", () => {
  it("매처는 *인데 if가 파일 고치기 도구를 가리키면 덮지 않는다", () => {
    expect(coversShell("*", "Edit(src/**)")).toBe(false);
  });
  it("매처가 Bash이고 if가 PowerShell이면(반대도) 덮지 않는다", () => {
    expect(coversShell("Bash", "PowerShell(Remove-Item *)")).toBe(false);
    expect(coversShell("PowerShell", "Bash(rm *)")).toBe(false);
  });
  it("매처가 Bash이고 if도 Bash면 덮는다. 매처가 Bash|PowerShell이고 if가 Bash여도 덮는다", () => {
    expect(coversShell("Bash", "Bash(rm *)")).toBe(true);
    expect(coversShell("Bash|PowerShell", "Bash(rm *)")).toBe(true);
  });
  it("if를 권한 규칙으로 읽지 못하면 덮지 않는다", () => {
    expect(coversShell("Bash", "Bash(rm")).toBe(false);
  });
});

describe("preToolUseGuards", () => {
  const events = {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }, { type: "command", command: "log.sh", async: true }] },
      { matcher: "Write|Edit", hooks: [{ type: "command", command: "fmt.sh" }] },
      { hooks: [{ type: "command", command: "x", asyncRewake: true }] },
      "bad",
    ],
    PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "after.sh" }] }],
  };
  it("PreToolUse 처리기마다 덮는지와 막을 수 있는지를 낸다. 명령은 싣지 않는다", () => {
    const guards = preToolUseGuards(events, "user", null);
    expect(guards).toEqual([
      { source: "user", pluginId: null, coversShell: true, canBlock: true },
      { source: "user", pluginId: null, coversShell: true, canBlock: false },
      { source: "user", pluginId: null, coversShell: false, canBlock: true },
      { source: "user", pluginId: null, coversShell: true, canBlock: false },
    ]);
    expect(JSON.stringify(guards)).not.toContain("guard.sh");
  });
  it("모양이 다른 설정은 처리기가 없는 것이다", () => {
    expect(preToolUseGuards(undefined, "managed", null)).toEqual([]);
    expect(preToolUseGuards({ PreToolUse: "x" }, "managed", null)).toEqual([]);
  });
  it("처리기는 공식 문서의 다섯 종류 가운데 하나이고 그 종류의 필수 값이 있어야 한다. 아니면 확인 훅으로 보지 않는다", () => {
    const at = (handler: unknown) => preToolUseGuards({ PreToolUse: [{ matcher: "Bash", hooks: [handler] }] }, "user", null);
    const bad = [{}, { type: "unknown", command: "x" }, { type: "command" }, { type: "command", command: "" }, { type: "http" }, { type: "mcp_tool", server: "s" }, { type: "prompt" }, { type: "agent", prompt: 3 }];
    for (const handler of bad) expect(at(handler)).toEqual([]);
    const good = [{ type: "command", command: "x" }, { type: "http", url: "http://localhost/hook" }, { type: "mcp_tool", server: "s", tool: "t" }, { type: "prompt", prompt: "p" }, { type: "agent", prompt: "p" }];
    for (const handler of good) expect(at(handler)).toEqual([{ source: "user", pluginId: null, coversShell: true, canBlock: true }]);
  });
  it("훅 파일은 맨 위 hooks 감싸개 안에 사건 묶음을 둔다. 감싸개가 없거나 뼈대가 형식에 맞지 않으면 파일째 읽히지 않는다", () => {
    const valid = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }], SessionStart: [] };
    expect(hookFileEvents({ description: "d", hooks: valid })).toBe(valid);
    expect(preToolUseGuards(hookFileEvents({ hooks: valid }), "user-plugin", "p@m")).toHaveLength(1);
    expect(hookFileEvents({ hooks: {} })).toEqual({});
    const broken = [valid, {}, "x", { hooks: [] }, { hooks: { PreToolUse: "x" } }, { hooks: { PreToolUse: ["bad"] } }, { hooks: { PreToolUse: [{ matcher: "Bash" }] } }, { hooks: { SessionStart: [{ hooks: [{ type: "command" }] }] } }];
    for (const file of broken) expect(hookFileEvents(file)).toBeNull();
  });
  it("인라인 훅은 감싸개 없이 사건 묶음 그대로다. 감싸개를 씌웠거나 뼈대가 형식에 맞지 않으면 읽히지 않는다", () => {
    const valid = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "g" }] }] };
    expect(inlineHookEvents(valid)).toBe(valid);
    for (const inline of [{ hooks: valid }, "x", [], { PreToolUse: [{ hooks: [{}] }] }]) expect(inlineHookEvents(inline)).toBeNull();
  });
  it("모든 사건의 명령 글을 모은다", () => {
    expect(hookCommandTexts({ SessionStart: [{ hooks: [{ command: "node", args: ["a.mjs", "--x"] }] }] })).toEqual(["node a.mjs --x"]);
  });
});

describe("hookCommandStrings(규칙 2.0.0)", () => {
  it("뼈대가 맞는 command 처리기의 command 글만 낸다. 다른 종류에 command 칸만 붙인 것과 처리기가 아닌 것은 빼고 args는 붙이지 않는다(짝 4차)", () => {
    const events = {
      SessionStart: [{ hooks: [{ type: "command", command: "a.sh", args: ["x"] }, { type: "http", url: "https://h", command: "fake.sh" }, { command: "no-type.sh" }, { type: "command", command: "" }] }],
      Stop: [{ matcher: "*", hooks: [{ type: "command", command: "b.sh" }] }],
    };
    expect(hookCommandStrings(events)).toEqual(["a.sh", "b.sh"]);
  });
});
