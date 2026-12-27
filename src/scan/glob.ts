// 파일 경로를 글로브 무늬로 견준다. 실제 Claude Code 2.1.356이 claudeMdExcludes의 무늬를 읽는 법을 따른다(짝 17차, 설계 10 「지침 파일의 범위」)

/** 무늬의 조각. 항목 하나에 맞는지 보거나, 항목을 몇 개든(없어도) 지난다 */
type Part<T> = ((item: T) => boolean) | "any";

/** 이보다 긴 무늬는 견주지 않는다 */
const MAX_PATTERN = 1_024;
/** 한 무늬에서 펴 보는 갈래의 수. 갈래가 곱으로 느는 무늬에서 멈추지 않게 한다 */
const MAX_BRANCHES = 1_000;
/** 확장 글로브의 묶음(@ 밖의 것)과 물음표로 시작하는 괄호. 이것이 든 무늬는 견주지 않는다(설계 「남은 한계」) */
const EXTENDED = /[!+*?]\(|\(\?/;
/** 맨 끝의 **가 앞의 이름까지에도(그 아래에 아무것도 없어도) 맞는 무늬. 앞의 이름이 별표로 끝나거나 **가 묶음 안에 있으면 그 아래의 것에만 맞는다 */
const OWN_TOO = /[^*](?:\/\*\*)+$/;
/** 이름 하나를 다 차지하는 **. 갈래를 펴다가 이어 붙은 별표 둘(별표가 든 묶음 뒤의 별표)과 섞이지 않게 먼저 표시해 둔다 */
const ANY_FOLDERS = /(^|[/{(,|])\*\*(?=[/}),|]|$)/g;
const ANY_MARK = "\0";
/** 대괄호 안에 이 글자가 있으면 글자 묶음으로만 읽는다 */
const CLASS_SIGNS = /[-*+?.^${}(|)[\]]/;

/** 조각들이 항목 전체에 맞는가. 조각마다 어디까지 맞았는지만 이어 가므로 별표가 많아도 되짚느라 느려지지 않는다 */
function fits<T>(parts: readonly Part<T>[], items: readonly T[]): boolean {
  let reach = [true, ...items.map(() => false)];
  for (const part of parts) {
    const before = reach;
    let open = false;
    reach = before.map((here, at) => (part === "any" ? (open ||= here) : at > 0 && before[at - 1]! && part(items[at - 1]!)));
  }
  return reach[items.length]!;
}

/** 대괄호 안의 글자 가운데 하나. 앞의 ^는 그 밖의 글자이고 a-z는 범위다 */
function oneOf(inside: readonly string[]): (char: string) => boolean {
  const other = inside[0] === "^";
  const list = other ? inside.slice(1) : inside;
  return (char) => {
    let hit = false;
    for (let at = 0; at < list.length; at++) {
      const range = list[at + 1] === "-" && at + 2 < list.length;
      hit ||= range ? list[at]! <= char && char <= list[at + 2]! : list[at] === char;
      if (range) at += 2;
    }
    return hit !== other;
  };
}

/** 폴더나 파일 이름 하나의 무늬를 글자마다의 조각으로 나눈다. 닫히지 않은 대괄호는 글자다 */
function nameParts(pattern: string): Part<string>[] {
  const chars = [...pattern];
  const parts: Part<string>[] = [];
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at]!;
    const end = char === "[" ? chars.indexOf("]", at + 1) : -1;
    if (char === "*" || char === ANY_MARK) parts.push("any");
    else if (char === "?") parts.push(() => true);
    else if (end !== -1) {
      parts.push(oneOf(chars.slice(at + 1, end)));
      at = end;
    } else {
      const plain = char === "\\" && at + 1 < chars.length ? chars[++at]! : char;
      parts.push((item) => item === plain);
    }
  }
  return parts;
}

/** at에서 연 중괄호(쉼표로 나눔)나 괄호(|로 나눔)의 갈래들과 닫은 자리. 닫지 않았으면 null이다 */
function groupAt(pattern: string, at: number): { options: string[]; end: number } | null {
  const [close, separator] = pattern[at] === "{" ? ["}", ","] : [")", "|"];
  const inner: string[] = [];
  const options: string[] = [];
  let from = at + 1;
  for (let index = from; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "\\") index++;
    else if (char === "[") index = Math.max(index, pattern.indexOf("]", index + 1));
    else if (char === "{" || char === "(") inner.push(char === "{" ? "}" : ")");
    else if (inner.length > 0) {
      if (char === inner.at(-1)) inner.pop();
    } else if (char === separator || char === close) {
      options.push(pattern.slice(from, index));
      if (char === close) return { options, end: index };
      from = index + 1;
    }
  }
  return null;
}

/**
 * 묶음의 갈래를 하나씩 편 무늬들. 중괄호는 쉼표가 있을 때만 묶음이고, 괄호는 늘 묶음이라 글자가 아니다(앞의 @는 묶음의 표시다).
 * 대괄호 안이 평범한 글자뿐이면 그 가운데 한 글자와 적힌 그대로를 둘 다 본다. fixed는 이미 편 앞쪽이다
 */
function* branches(pattern: string, fixed = ""): Generator<string> {
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!;
    const head = fixed + pattern.slice(0, at);
    if (char === "\\") at++;
    else if (char === "[") {
      const end = pattern.indexOf("]", at + 1);
      if (end === -1) continue;
      const inside = pattern.slice(at + 1, end);
      if (!CLASS_SIGNS.test(inside)) {
        for (const written of [`[${inside}]`, `\\[${inside}\\]`]) yield* branches(pattern.slice(end + 1), head + written);
        return;
      }
      at = end;
    } else if (char === "{" || char === "(") {
      const group = groupAt(pattern, at);
      if (group === null || (char === "{" && group.options.length === 1)) continue;
      for (const option of group.options) yield* branches(option + pattern.slice(group.end + 1), char === "(" ? head.replace(/@$/, "") : head);
      return;
    }
  }
  yield fixed + pattern;
}

/**
 * 절대 경로 path가 무늬에 맞는가. **는 폴더 몇 개든, *와 ?는 폴더나 파일 이름 하나 안의 글자이고 점으로 시작하는 이름도 맞는다. 앞의 !는 뒤집는다.
 * 별표로 끝난 이름 뒤에 오는 맨 끝의 **는 그 아래의 것에만 맞는다(OWN_TOO). 그래서 폴더 바로 아래의 파일은 두고 안쪽 폴더의 것만 뺄 수 있다.
 * 대소문자를 가린다. 윈도우에서는 역빗금을 모두 폴더 구분으로 읽고 드라이브 글자의 대소문자만 가리지 않는다. 다른 운영체제에서 역빗금은 다음 글자를 그대로 읽게 한다.
 * 경로와 글자가 똑같은 무늬는 그 안의 기호를 무늬로 읽지 않는다
 */
export function globHits(pattern: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === "win32";
  const slashed = (text: string): string => (windows ? text.replaceAll("\\", "/") : text);
  const upperDrive = (text: string): string => (windows ? text.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : text);
  const target = upperDrive(slashed(path));
  const names = target.split("/");
  let body = slashed(pattern);
  if (upperDrive(body) === target) return true;
  if (body.length > MAX_PATTERN || EXTENDED.test(body)) return false;
  let turned = false;
  for (; body.startsWith("!"); body = body.slice(1)) turned = !turned;
  let left = MAX_BRANCHES;
  for (const branch of branches(body.replace(ANY_FOLDERS, `$1${ANY_MARK}`))) {
    const parts = upperDrive(branch).split("/").map((name): Part<string> => {
      if (name === ANY_MARK) return "any";
      const chars = nameParts(name);
      return (item) => (item === "" ? name === "" : fits(chars, [...item]));
    });
    if (parts.at(-1) === "any" && !OWN_TOO.test(body)) parts.push(() => true);
    if (fits(parts, names)) return !turned;
    if (--left === 0) break;
  }
  return turned;
}
