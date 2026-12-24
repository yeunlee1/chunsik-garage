// 설치(스캐너가 본 것)를 세션 기록의 이름과 맞출 때 쓰는 꼴을 만든다. MCP 서버는 설정 이름·도구 이름 꼴·플러그인 꼴, 스킬은 폴더 이름·머리말 이름(플러그인은 '<플러그인>:<스킬>')이다(순수 함수, 설계 10 「설치와 기록의 이름을 잇는 법」)

/** 도구 이름 꼴. 영문자·숫자·_·- 밖의 글자를 _로 바꾼다(공식 문서 mcp, permissions). */
export function toolForm(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** 도구 이름(mcp__<서버>__<도구>)의 서버 자리에 적히는 꼴 전부. 플러그인에 든 서버는 앞에 plugin_<플러그인>_이 붙는다(공식 문서 mcp, permissions). */
export function mcpToolForm(name: string, pluginName: string | null): string {
  return toolForm(pluginName === null ? name : `plugin_${pluginName}_${name}`);
}

/** 호출한 도구 이름(mcp__<서버>__<도구>)에서 얻는 서버 자리의 꼴. 1단계 요약처럼 둘째 자리의 첫 __ 앞까지만 쓴다. 이름이 _로 끝나면 그 _는 뒤의 __와 이어져 떨어져 나간다(설계 9.5, 10). */
export function callForm(name: string): string {
  return `mcp__${toolForm(name)}__`.split("__")[1]!;
}

/** MCP 서버 설치가 기록에 남을 수 있는 이름들(설계 10 「설치와 기록의 이름을 잇는 법」). 중복 없이 차례대로 낸다. */
export function mcpRecordNames(name: string, pluginName: string | null): string[] {
  return [...new Set([pluginName === null ? name : `plugin:${pluginName}:${name}`, callForm(mcpToolForm(name, pluginName))])].sort();
}

/** 스킬 설치가 기록에 남을 수 있는 이름들. 사용자·프로젝트 스킬은 폴더 이름과 머리말 이름, 플러그인 스킬은 그 앞에 '<플러그인>:'을 붙인다. */
export function skillRecordNames(dirName: string, declaredName: string | null, pluginName: string | null): string[] {
  const bare = [dirName, ...(declaredName === null ? [] : [declaredName])];
  if (pluginName === null) return [...new Set(bare)].sort();
  const prefix = `${pluginName}:`;
  return [...new Set(bare.map((name) => (name.startsWith(prefix) ? name : `${prefix}${name}`)))].sort();
}
