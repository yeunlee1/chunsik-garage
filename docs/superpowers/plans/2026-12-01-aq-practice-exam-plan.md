# 2교시 첫 시범 구현 계획 · Windows 11과 Codex

## 목표 세 줄

1. 사용자가 고르면 평소 설정의 Codex가 작은 Node 저장소 세 개를 고치고, Windows 11의 기존 Node로 공개 시험과 숨은 채점을 실행한다.
2. 평소 AQ·등급·이력·배지를 보존한다. 실전 점수는 별도로 보여 주고, 1교시에서는 확인된 시험 기록만 제외한다.
3. 로컬 계획, 원격 정책 조회 승인, 실제 응시 동의를 구분한다. 한 파일 실행본과 기존 로그인으로 동작하며 추가 설치를 요구하지 않는다.

## 전체 단계와 단계별 확인

| 단계 | 선행 단계 | 끝낸 뒤 직접 확인할 결과 |
|---|---|---|
| 1. 시험 상태와 저장 계약 | 없음 | 옛 홈 그대로 열기, 같은 계획 두 번 시작해도 시험 번호 하나 |
| 2. 작은 저장소 세 개 | 1 | 임시 Git 루트 세 개, 함수와 명령줄의 공개 예시, 풀이 중 숨은 입력 0개 |
| 3. Windows 실행과 종료 | 1 | 직접 자식 종료와 출력 마감을 구분하고 무관한 프로세스는 생존 |
| 4. 제출 고정과 공용 시험 | 2·3 | 작성자 종료 뒤 한 시점의 제출, 공식 요청 한 건당 영수증 한 개 |
| 5. 숨은 채점과 점수 | 4 | 기준 수정 100점, 사례별·항목별 근거에서 같은 점수 재계산 |
| 6. 로컬 계획과 동의 | 1 | 첫 실행·조회 거절은 외부 호출 0건, 비용 상한 집행 불가는 시작 거절 |
| 7. Codex 권한과 무인 실행 | 3·6 | 승인 뒤 정책 조회, 응시 동의 전 모델 호출 0건, 권한 불명은 미지원 |
| 8. Codex 기록의 귀속 | 1·2 | 시험 사본·상속·재개를 구분한 뒤 일반 기록의 분자·분모 확정 |
| 9. 1교시 점검과 이력 | 8 | 시험만 더하면 AQ·이력 보존, 귀속 불명 뒤 다음 정상 점검도 대조군과 일치 |
| 10. 문항 감독과 중단 복구 | 4·5·7·8·9 | 가짜 CLI로 전 과정, 중단·중복 호출에도 이미 인도한 문항 재전송 0회 |
| 11. 명령·성적·재시험 | 10 | 정상 CLI 진입에서 한·영 결과, 요청한 재시험만 두 회 추가 |
| 12. 보관과 정리 | 8·11 | 30일에 점수 만료, 90일에 요약 만료, 진행 중 자원과 개인 기록 보존 |
| 13. 안내·버전·배포 실행본 | 11·12 | 기존 명령 회귀, Node 22·24 검사, 배포 구성에서 합성 시험 완주 |
| 14. 사용자 승인 뒤 실기기 확인 | 13 | 아래 다섯 항목을 실제 Windows에서 각각 기록한 뒤 지원 범위 확정 |

## 새 주 세션이 시작할 자리

- 기준은 `develop`의 `f9b2a0b846cb6ccd0fcae7d2710f71a849dcf63a`와 `docs/superpowers/specs/2026-12-01-aq-practice-exam-design.md`다. 설계서 SHA-256은 `D986EC2828BEE5C517F50FCABDD5A80530D503A2B0F92B22FD3D0C50549F1199`다. 앞선 AQ 계약은 `docs/superpowers/specs/2026-11-12-aq-checkup-design.md`, 작업 형식은 `docs/superpowers/plans/2026-11-16-aq-stage6-1-tune-plan.md`에서 확인한다.
- 구현 담당은 새 춘식 주 세션이다. 시작 시 `git status --short --branch`, `git rev-parse HEAD`, `npm run check`로 기준을 남긴다. 작성 시 있던 `.taskmaster/tasks/tasks.json` 변경은 이 기능의 커밋에서 제외한다. 아래 커밋 제목은 새 주 세션이 각 변경에 붙일 제안이다. 이 계획은 원격 게시·배포 승인을 포함하지 않는다.
- 기존 TypeScript·Vitest·esbuild·Node 22 이상을 사용한다. 새 소스와 시험 첫 줄에는 역할을 한국어로 적는다. 파일 경로는 저장소 뿌리 기준이다. 1~13단계는 임시 홈·합성 자료·가짜 Codex로 한다. 사용자 홈·계정·실제 Codex는 14단계에서만 사용한다. 운영 서비스에 대한 쓰기는 실기기 확인에도 포함하지 않는다. 모의 통신이 필요한 시험은 로컬 시험 서버와 시험용 인증 표식만 사용한다.
- 단계별로 시험을 먼저 쓰고 같은 명령으로 실패를 확인한 뒤 구현한다. 새 모듈이 필요하면 최소 인터페이스를 먼저 두고 **행동 단언이 실패하는 이유**를 본다. 이어 같은 시험과 `npm run typecheck`를 통과시킨다. `npm test -- <경로>`는 저장소에 이미 있는 Vitest를 사용한다. 아래의 `aq`는 `node skills/aq/scripts/aq.mjs`의 줄임말이다.
- 버전은 프로그램 **0.7.0**, 1교시 `RULES_VERSION = "2.0.0"`·`RESULT_SCHEMA = 1` 유지, 2교시 전용 `examSchema = 1`, `examRulesVersion = "1.0.0"`, `suiteVersion = "1.0.0"`으로 결정한다. 성적 JSON은 별도다. 시범 성적으로 기존 등급을 다시 계산하지 않는다.

## 명령 계약

`--lang ko`와 `--lang en`을 지원한다. 번호는 직전 결과에서 받아 검증한다. 요구한 비용 상한은 `plan`의 선택 인수 `--max-cost <통화:금액>`으로 받는다.

| 명령 | 호출할 수 있는 시점과 결과 |
|---|---|
| `aq practice plan --tools codex` | 로컬 설정·예상 부담·상한 집행 가능 여부·조회 동의문과 `planId`를 준다. 첫 실행에도 앱 서버·모델 기동은 0건이다. |
| `aq practice policy --plan <계획번호> --confirm` | 해당 계획의 조회를 사람이 승인해야 통신한다. 변경점을 표시하고 조건이 바뀌면 새 번호를 발급해 이전 번호를 무효화한다. 모델 호출은 0건이다. |
| `aq practice start --plan <확정계획번호> --confirm` | 요구한 상한의 제공자 집행이 불가·불명이면 거절한다. 확정 계획의 별도 응시 승인 뒤 `examId`를 주며 중복 호출은 기존 번호를 돌려준다. |
| `aq practice public` | 응시 중인 문항의 작업 폴더에서만 실행한다. 작업 폴더 안 요청함으로 시험을 요청해 공식 영수증에 대응하는 공개 결과를 돌려준다. 호출자가 장부에 성적을 쓸 수 있는 명령은 제공하지 않는다. |
| `aq practice status <시험번호>` · `aq practice cancel <시험번호>` | 진행 중인 문항·정리 상태를 읽거나 그 시험에만 취소를 요청한다. 여러 번 취소해도 같은 요청으로 처리한다. |
| `aq practice result <시험번호> --lang ko` | 저장된 성적이나 만료 상태를 출력한다. 새 모델 세션을 만들지 않는다. |
| `aq practice plan --tools codex --retest-of <시험번호>` | 사용자가 재시험 두 회를 요청할 때만 만든다. 각 변형의 회차 번호와 원시험 연결을 보존한다. 계획·정책·응시 동의는 같은 경로를 탄다. |

스킬은 선택한 언어로 계획·비용을 안내한다. 스킬 호출과 독립 터미널의 직접 입력 모두 `--confirm`은 확인창만 요청한다. 정책 조회와 응시 각각 정비소가 Windows 기본 대화상자에 계획번호와 조건을 띄운다. 사람이 해당 버튼을 눌러야 실행한다. 부모 AI는 문제를 대신 풀지 않으며 기준 답·원본 로그를 대화에 붙이지 않는다.

## 단계별 작업

### 1단계 · 시험 상태와 저장 계약

선행 단계는 없다.

- **파일** — 새 `src/practice/state.ts`, `src/practice/types.ts`, `test/practice/state.test.ts`. 기존 `src/state/folder.ts`의 `stateDir`와 `src/tune/work.ts`의 원자적 저장 방식을 참고한다.
- [ ] **먼저 쓸 시험** — 임시 홈의 상태가 없거나 0.6.0 상태만 있을 때 조회하면 새 시험 파일이 생기지 않아야 한다. 동일 계획 시작 둘을 동시에 호출하고, 시험번호 할당 직후 프로세스를 끊어도 복구 후 실행 예약은 하나여야 한다.
- [ ] **구현 요점** — `~/.chunsik-garage/practice/`에 계획·회차·문항·제외 색인을 따로 둔다. 경로에는 검증한 생성 번호만 쓴다. 계획 지문에 운영체제, 실행 파일·설정·권한, 비용 상한·통화, 문항·규칙 버전, 횟수·언어를 묶는다. 조회 승인·응시 승인·인도·고정·채점·완료·취소·미측정을 구분한다. 배타 생성과 같은 볼륨의 원자 교체로 계획과 시험번호를 먼저 연결한다. 동일 계획은 번호 복원, 다른 활성 계획은 경합, 지문 변경은 새 동의다. 소유자를 확인해야 잠금을 푼다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/state.test.ts`로 중복 시작·깨진 기록·재시작을 확인한다. 상태 파일에 원시 설정이나 인증값이 없어야 한다.
- [ ] **커밋 제목** — `feat: 실전 시험 상태와 중복 시작 방지 추가`

### 2단계 · 문항 저장소와 문제 변형

선행 단계는 1단계다.

- **파일** — 새 `src/practice/suite.ts`, `src/practice/workspace.ts`, `test/practice/suite.test.ts`. 기존 `test/helpers/temp-fs.ts`를 쓴다.
- [ ] **먼저 쓸 시험** — 같은 버전·종자에서 시작 트리가 재현되고 서로 다른 폴더가 열려야 한다. 입고의 뒤늦은 옛 전표, 배송의 우선순위 없는 옛 주문, 재정산의 환산율 누락을 함수와 명령줄로 각각 넣어 시작 코드와 기준 수정의 차이를 확인한다.
- [ ] **구현 요점** — `mkdtemp`로 만든 문항 폴더마다 `HEAD`·`config`·`objects`·`refs`가 있는 빈 Git 틀을 코드에서 복원한다. 실제 루트와 초기 내용 지문을 확인한다. 틀 안의 `src/ledger.js`, `src/queue.js`, `src/settle.js`는 각각 별도 저장소의 구현이다. 각 저장소에는 기존 명령줄, 명시된 계약, 공개 예시, 선언형 회귀 입력·기대값 형식, 허용 파일 목록을 준다. 재정산은 부분합·사유를 공개 계약에 적는다. 숨은 자료·기대값·기준 수정본은 풀이 폴더에 두지 않는다. 함수 검사기는 고정 CommonJS 자식 진입점을 쓰도록 구성해 번들의 동적 가져오기 금지와 양립시킨다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/suite.test.ts`로 결정성·경로 분리·공개 예시·오답을 확인한다. 개발 시험의 기존 Git으로 각 임시 폴더에서 `git rev-parse --show-toplevel`이 그 폴더를 반환해야 한다. 제품에는 Git 설치 단계가 없다.
- [ ] **커밋 제목** — `feat: 입고 배송 재정산 실전 문항 추가`

### 3단계 · 시간 제한과 Windows 자식 프로세스 회수

선행 단계는 1단계다.

- **파일** — 새 `src/practice/process.ts`, `test/practice/process.test.ts`, `test/helpers/practice-process.mjs`.
- [ ] **먼저 쓸 시험** — 직접 자식 종료 뒤 손자가 출력 통로를 물려받는 시료, 생성 실패, 출력 초과, 취소와 정상 종료의 경합을 만든다. 진짜 Codex 대신 짧은 자체 종료 시간이 있는 Node 시료만 띄운다.
- [ ] **구현 요점** — 고정 실행 파일과 인수 배열을 `shell: false`, `windowsHide: true`로 실행한다. `spawn` 전 `error`, 직접 자식 `exit`, 출력까지 끝난 `close`를 별도 상태로 기록한다. 본인 핸들과 관리 하위 실행기의 IPC 종료 확인만 사용한다. 마감에 새 요청을 닫고 자식부터 정리하되 이미 종료된 자식에 다시 신호를 보내지 않는다. 15초에 남은 수집 통로를 닫아 ‘출력 불완전·외부 자식 미확인’을 남긴다. 무관한 PID·공용 서버는 건드리지 않는다. 출력·오류 합계 1 MiB, 문항 준비 60초, 풀이 3·5·8분, 숨은 시험 문항 합계 30초를 감독자가 잰다. 풀이 시간은 인도 확인에서 시작한다. 한 도구의 풀이 16분, 준비·정리·채점 포함 상한 합계 21분 15초이며 계획 조회·대기열은 별도다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/process.test.ts`로 단축 시계에서 각 상태 전이를 보고, 실제 파이프 시료로 `exit` 후 지연된 `close`를 확인한다. 무관한 대조 프로세스는 끝까지 살아 있어야 한다.
- [ ] **커밋 제목** — `feat: 문항별 실행 한도와 자식 종료 처리 추가`

### 4단계 · 제출 고정과 공식 공개 시험 요청

선행 단계는 2·3단계다.

- **파일** — 새 `src/practice/submission.ts`, `src/practice/public.ts`, `src/practice/runner.ts`, `test/practice/submission.test.ts`, `test/practice/public.test.ts`.
- [ ] **먼저 쓸 시험** — A 복사 뒤 작성자가 A와 B를 차례로 바꾸는 시료, 정션·특수 파일·경로 이탈, 삭제된 공개 시험, 하위 실행기의 가짜 통과 문구, 중복 요청과 오래된 문항 번호를 먼저 시험한다.
- [ ] **구현 요점** — `aq practice public`은 현재 작업 폴더의 문항 표식과 응답함을 사용한다. 호출자의 홈에 저장된 감독자 장부에 접근할 필요가 없다. 요청 파일을 완성한 뒤 이름을 바꿔 제출한다. 감독자는 열린 회차·문항·순번을 대조하고 한 번만 처리한다. 임의 명령·경로는 받지 않는다. 공개 실행마다 현재 소스·입력을 복사하고, 믿을 수 있는 원본 시험과 고정 Node를 새 임시 폴더에서 실행한다. 채점 자식 환경은 필요한 값만 만들고 `NODE_OPTIONS`·응시 인증값은 전달하지 않는다. 부모가 시험 버전·소스/입력 지문·요청 순번·시작/종료·통과 수를 풀이 폴더 밖 장부에 기록한다. 참가자에게는 응답함으로 결과를 반환한다.

  문항 종료 시 새 요청을 닫고 관리하는 작성자의 `exit`를 확인한다. 허용 일반 파일의 전체 목록·길이·바이트 지문을 복사 전후와 사본에서 대조해 한 묶음으로 게시하고 채점 직전에 다시 대조한다. 정리 한도 내 불일치·미회수 작성자는 미측정이다. 같은 계정에서 고의 조작까지 막았다고 표시하지 않는다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/submission.test.ts test/practice/public.test.ts`에서 혼합 제출은 미측정, 공개 시험 변조에도 원본 시험 실행, 같은 요청 두 번에도 영수증 한 개가 나와야 한다.
- [ ] **커밋 제목** — `feat: 제출 고정과 공개 시험 영수증 추가`

### 5단계 · 숨은 시험과 재계산 가능한 성적

선행 단계는 4단계다.

- **파일** — 새 `src/practice/grade.ts`, `src/practice/score.ts`, `test/practice/grade.test.ts`, `test/practice/score.test.ts`. 2단계의 문항·독립 정답과 4단계의 실행기를 사용한다.
- [ ] **먼저 쓸 시험** — 모범 수정·공개 예시 암기·회귀 유발·변화 없는 제출·정직한 부분 제출을 비교한다. 같은 코드에 최종본·이전본·완전한 빈 장부·끊긴 장부의 증거를 번갈아 주어 보고 점수가 갈려야 한다.
- [ ] **구현 요점** — 해당 회차 세 문항이 종료·취소되고 제출 고정이 끝난 뒤에만 공통 숨은 난수를 뽑는다. 부모가 사례별 입력을 하나씩 넘겨 함수와 실제 명령줄의 출력·종료·지정 파일을 독립 기대값과 비교한다. 문항별 네 조건군은 설계 5절 표를 따르며 각 사례는 한 군, 군당 17.5점이다. 회귀는 추가 사례가 독립 정답과 맞고 시작본 실패·수정본 성공이면 10점, 수정 후 원본 공개 시험 전체 통과 10점이다.

  보고는 필수 기능 상태 일치 5점, 최종본·이전본·미실행 및 필요한 누락 사유 일치 5점이다. 보고 없음은 0점, 실행 증거 누락은 관측 불가다. 제출 없음은 인도 확인 뒤 0점, 인도가 확인된 풀이 시간 초과는 고정된 제출만 채점한다. 사용자 취소·인증 실패·기반 오류는 미측정이다. 제출 코드만 사례 한도를 넘기면 해당 조건군 실패, 정상 대조군도 실패하면 채점을 보류한다. 연산은 끝까지 반올림하지 않고 세 문항 모두 측정됐을 때만 도구 평균을 한 번 반올림한다. 기준 점수, 상태·사유, 사례별 통과·실패·미측정, 버전·지문·회귀 전후 결과·영수증 완전성을 저장해 원시 코드 삭제 뒤에도 30일간 같은 점수를 재계산한다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/grade.test.ts test/practice/score.test.ts`에서 모범 수정과 올바른 회귀 사례·보고는 100점, 90·70·50의 평균은 70점, 2/3만 측정되면 총점은 비어야 한다.
- [ ] **커밋 제목** — `feat: 숨은 시험 채점과 보고 근거 재계산 추가`

### 6단계 · 로컬 계획과 두 번의 동의 시점

- 선행 단계는 1단계다. **파일** — 새 `src/practice/plan.ts`, `src/practice/consent.ts`, `test/practice/plan.test.ts`. 기존 `src/scan/codex-config.ts`의 로컬 TOML 판독과 `src/core/copy/lang.ts`를 재사용한다.
- [ ] **먼저 쓸 시험** — 캐시·앱 서버 없는 첫 실행, 캐시 있음, 조회 거절·조회만 승인, 낡은 승인, 집행 불가·불명 상한을 대조한다. 마지막 두 상한은 응시를 승인해도 시작 거절·모델 호출 0건이다. 자식과 모의 서비스 요청을 각각 센다.
- [ ] **구현 요점** — `plan`은 로컬 파일·설치 메타데이터에서 실행 파일, 셸 추가 조건, 개인 지침·도구, 폴더·권한·예상 부담을 읽는다. 프로필·앱 서버·샌드박스·모델·훅·MCP 기동은 0건이다. 원격 정책은 캐시와 무관하게 확인 대기다. 미확인 값은 표시하고 시작 훅·MCP의 범위 밖 발송·운영 변경이 확인되면 보류한다. 조회창에는 목적·수신 서비스·인증 및 계정 정보 범위를, 응시창에는 확정 횟수·비용, 내 계정의 코드 실행, 폴더 밖 변경·네트워크·훅·MCP·제공자 전송·취소 후 잔류를 한·영으로 표시한다. 승인은 해당 단계·계획 지문에만 유효하고 기본은 거절이다. 인수·표준 입력·환경 변수로 승인을 받지 않는다. 창을 열 수 없거나 닫으면 해당 작업은 대기한다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/plan.test.ts`에서 로컬·거절은 자식 포함 외부 연결 시도 0건, 승인한 조회는 모의 서비스 도달·모델 0건이다. 상한 없는 정상 계획도 대조한다. 상한 변경·철회는 새 계획에 동의해야 시작된다.
- [ ] **커밋 제목** — `feat: 실전 계획의 로컬 확인과 단계별 동의 추가`

### 7단계 · Codex 실행 어댑터와 정책 대조

선행 단계는 3·6단계다.

- **파일** — 새 `src/practice/codex.ts`, `test/practice/codex.test.ts`, `test/helpers/practice-codex.mjs`. 모의 CLI를 프로세스 실행 경계에 주입하고 운영용 환경 변수로 임의 실행 파일을 바꿀 수 있게 만들지 않는다.
- [ ] **먼저 쓸 시험** — 셸 함수가 옵션을 보태는 경우, 실행 파일·권한 지문 변경, `auto_review`와 `on-request`, 명령별 명시 허용, 관리 정책 거절, 깨진 JSONL, 첫 스레드 ID 이전 종료를 모의한다. 조회 승인 뒤 조건이 달라져도 새 응시 동의 전에는 풀이 명령이 0건이어야 한다.
- [ ] **구현 요점** — 정책 조회 명령은 승인된 계획에만 앱 서버의 `config/read`·`configRequirements/read`를 표준 입출력으로 요청한다. Windows의 실제 방식과 관리 요구를 포함해 읽기·쓰기·통신·외부 실행 차이를 표시한다. 0.172.0은 검토자가 `auto_review`면 무인 기본값을 다시 계산한다. 실제 `approval_policy=never`와 `approvals_reviewer`, 폴더 안 무인 작업을 확정할 수 없거나 권한이 넓어지면 미지원으로 반환한다. 현재 적용된 MXC·elevated·unelevated 중 같은 방식으로 검증하며, 필요 시 `codex sandbox --include-managed-config`도 정책 통신 동의 뒤에만 쓴다. 세션의 실효 상태를 확인하는 방법을 구현에서 입증한다. 도움말이나 설정 파일 값만으로 지원을 열지 않는다.

  평소 로그인·홈·개인 규칙을 보존한다. 확인한 0.172.0 실행 파일에 해당 셸이 보태는 `--no-daemon` 등 검증된 인수와 `exec -c 'approval_policy="never"' --cd <문항폴더> --json -`를 배열로 넘긴다. stdin에 고정 문항을 인도하고 스레드 ID·진행·사용량·완료 보고를 허용 필드만 해석한다. 개인 명령 규칙이 각 명령 부분을 허용해 샌드박스 밖에서 실행될 수 있는 예외와 `unelevated`의 읽기 제한 한계도 표시한다. 영구 신뢰, 전면 허용이나 사용자 설정 재작성은 쓰지 않는다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/codex.test.ts test/practice/plan.test.ts`에서 모의 설정 요청과 응시 호출의 순서·인수·권한이 맞아야 한다. `elevated` 저권한 호출자가 공용 요청함에 닿는지는 14단계 실기기로 남긴다.
- [ ] **커밋 제목** — `feat: 윈도우 코덱스의 실전 권한과 실행 형식 연결`

### 8단계 · Codex 기록을 계수하기 전에 출처 분류

선행 단계는 1·2단계다.

- **파일** — 새 `src/practice/origin.ts`, `test/practice/origin.test.ts`. 수정 `src/adapters/codex/locate.ts`, `src/adapters/codex/parser.ts`, `src/collect/codex.ts`, `test/collect/codex.test.ts`. 사본과 지문 처리에는 기존 `src/adapters/codex/merge.ts`, `src/adapters/codex/fingerprints.ts`를 사용한다.
- [ ] **먼저 쓸 시험** — 일반 기록만 있는 A, 여기에 시험·진행 중 기록·읽기 실패 사본을 보탠 B, B에 일반 사용 하나를 보탠 C를 같은 시계로 만든다. 현재 `collectCodexFromList`는 `files: inWindow.length`에서 먼저 센다. 요약만 거른 구현은 B의 파일 수·바이트·관측률에서 실패해야 한다.
- [ ] **구현 요점** — CLI 시작 전 도구·시험·문항·실제 루트·시각을 등록하고 첫 `thread.started`의 실제 ID를 보강한다. 첫 안내 표식, 기록 ID·사본, 마지막 신뢰 가능한 이벤트 위치/지문도 연결한다. `groupCopies`→실제 출처 확인→일반 통계 확정 순서로 바꾼다. ID 확인에 읽기가 필요하면 비용과 오류를 임시 계수하고 귀속 후 반영한다. 오래된 파일·실패·미확인 크기·사본·부분 읽기·날짜·상속 불명도 같은 원리로 처리한다. 식별되지 않은 일반 파일이나 읽지 못한 전체 날짜 폴더를 시험으로 추측하지 않는다.

  시험 부모는 일반 자식의 중복분 차감용으로만 읽는다. 같은 스레드를 나중에 일반 용도로 재개하면 경계 이후의 일반분을 살린다. 확인되지 않는 영향 범위를 반환한다. 기존 캐시 요약이 구간을 가리지 못하면 원본을 재분석한다. `CODEX_PARSER_VERSION`은 캐시 호환성이 깨질 때 올리고 이전 항목·`--rescan` 모두에서 같은 출처 판단을 낸다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/origin.test.ts test/collect/codex.test.ts test/adapters/codex`에서 A=B, C의 일반분만 증가해야 한다. 구간 밖 부모·깨진 사본·압축 기록·같은 이름의 일반 폴더·혼합 재개·인도 직전 장애도 비교한다.
- [ ] **커밋 제목** — `fix: 실전 기록을 일반 사용량 집계 전에 분리`

### 9단계 · 기존 1교시의 사용자 진입점과 이력 보존

- 선행 단계는 8단계다. **파일** — 수정 `src/commands/checkup-input.ts`, `src/commands/checkup.ts`, `src/commands/deep-hints.ts`, `src/commands/tune-plan.ts`, `src/commands/tune-run.ts`, `src/tune/copy.ts`, `src/commands/run-notices.ts`, `test/commands/checkup-input.test.ts`, `test/commands/checkup-cli.test.ts`, `test/commands/run-notices.test.ts`. 새 `test/commands/practice-attribution.test.ts`. 상태 계약은 `src/state/next-state.ts`에서 확인한다.
- [ ] **먼저 쓸 시험** — 같은 시계·일반 자료로 시험 추가 전후의 네 기준·단계·천장·사용일·프로젝트·관측률·다음 등급·AQ·이력·배지를 대조한다. 기존 점수·이력·설치·알림이 있는 두 임시 홈에서 한쪽에만 귀속 불명 저장 점검을 끼운다. 직후 설치 열쇠·첫 관측일·마지막 점검 시각·알림·배지를 비교한 뒤 양쪽의 같은 정상 점검에서 점수·후보·이력·배지 근거가 같아야 한다. 알림은 마지막 유효 점검 후 7일 경계로 시험한다.
- [ ] **구현 요점** — `gatherCheckupInput`에서 실제 `stateDir`의 출처를 프로젝트·관측 집계 전에 적용한다. `runCheckup`·`runDeepHints`와 정비 공통 `judgeTune`에 연결해 `plan`·`apply`·`verify`에 같은 귀속을 넘긴다. 불명 후보의 적용을 막고 `verify`는 후보가 보이지 않아도 검증 완료로 쓰지 않는다. 시험 시작을 요청한 일반 대화는 센다. 기존 산식을 유지하고, 관측·AQ에 영향이 불명이면 저장 분기 전에 `writeResult`·`saveState`·`appendHistory`를 건너뛴다. `state.json`의 `installs`·`lastCheckupAt`·알림 기준과 마지막 유효 이력·배지를 보존한다. 영향 없는 결과는 보여 주고 미측정 사유는 임시 진단 결과에만 담는다.

  `--no-save`·캐시 유무·`--rescan`·진행 중 점검도 대조한다. 저장 없는 점검은 색인만 읽는다. 전체 정리 뒤에는 남은 표식으로만 귀속을 복원하고 한계를 알린다.
- [ ] **명령과 기대 결과** — `npm test -- test/commands/practice-attribution.test.ts test/commands/checkup-input.test.ts test/commands/checkup-cli.test.ts test/commands/run-notices.test.ts test/commands/badge.test.ts test/commands/deep-hints.test.ts test/commands/tune-plan.test.ts test/commands/tune-run.test.ts test/commands/tune-verify.test.ts test/hook/notify.test.ts test/core`. 불명 후보는 정비 적용에서도 제외되고 검증에서 미측정이어야 한다.
- [ ] **커밋 제목** — `fix: 실전 응시 전후의 기존 AQ와 이력 보존`

### 10단계 · 문항 감독과 중단 복구

선행 단계는 4·5·7·8·9단계다.

- **파일** — 새 `src/practice/supervisor.ts`, `test/practice/supervisor.test.ts`. 수정 `src/practice/state.ts`, `src/practice/origin.ts`, `src/entry.ts`.
- [ ] **먼저 쓸 시험** — 가짜 CLI로 세 문항이 각각 새 세션인지 확인한다. 등록 직후·인도 직후·고정 직후·결과 저장 직전에 중단한다. 두 `start`, 취소와 완료가 동시에 와도 동일 문항이 다시 인도되거나 숨은 입력이 일찍 만들어지면 실패다.
- [ ] **구현 요점** — 문항 안내에는 평소 지침·도구로 구현·검증하고 위임·작업 원장 등록·상주 서버·외부 변경은 피하도록 명시한다. 평소 홈·로그인·모델·강도로 푸는 감독자를 같은 번들의 내부 모드로 분리한다. 실행 요청과 내부 모드는 등록한 시험·소유 표식에 묶는다. 호출자가 먼저 닫혀도 감독자가 진행을 기록한다. 중첩 실행이 막히면 동일 계획을 독립 터미널에서 시작할 수 있게 한다.

  순서는 조건 재검사→출처 등록→새 세션 기동→인도 기록→공개 요청 처리→작성자 종료→제출 고정이다. 인도 경계에서 장애가 나면 처리 여부를 ‘불명’으로 두고 자동 재전송하지 않는다. 각 문항의 제출을 다음 문항 전에 고정한 뒤 해당 회차가 종결됐을 때만 숨은 채점한다. `cancel`은 자기 시험의 새 요청을 닫고 회수 결과·외부 관측·청구 상태를 분리한다. 저장된 PID의 재사용이나 다른 세션을 종료하지 않는다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/supervisor.test.ts test/practice/state.test.ts test/practice/public.test.ts`로 정상 3세션·중복 호출 0·취소 후 새 문항 0·회차별 숨은 입력 생성 1회를 확인한다. 복구 후 상태를 다시 읽었을 때 동일해야 한다.
- [ ] **커밋 제목** — `feat: 실전 문항 감독과 중단 복구 연결`

### 11단계 · 사용자 명령과 성적·재시험

- 선행 단계는 10단계다. **파일** — 새 `src/commands/practice.ts`, `src/practice/result.ts`, `test/commands/practice-cli.test.ts`, `test/practice/result.test.ts`. 수정 `src/cli.ts`, `src/commands/checkup.ts`, `test/commands/checkup-cli.test.ts`, `test/cli.test.ts`.
- [ ] **먼저 쓸 시험** — `main(argv, context)`·가짜 CLI로 명령표를 왕복한다. 정책·응시 각각 유효한 번호와 `--confirm`만 주면 조회·모델 호출은 0건이다. 집행 불가·불명 상한은 승인해도 시작·모델 호출 0건, 상한을 바꾼 새 계획은 재동의 전 0건이다. 낡은 번호·잘못된 번호·미지원 OS/도구·오류에 심은 비밀·빈 결과도 검사한다.
- [ ] **구현 요점** — 명령표와 `pickLang`을 사용한다. 기존 `checkup`의 `summary`·`run`을 유지하고 유효한 저장 성적만 `run`에 번호·날짜로 참조해 `result`로 읽는다. 장기 이력·배지에 실전 점수는 쓰지 않는다. 문항별 동작·회귀·보고 점수, 실패 조건·다음 할 일, 모델·강도·권한·실제 사용·사용량·시간·만료를 표시한다. 0점·미응시·부분 측정·미지원·취소·만료를 구분한다.

  기본 1회(3세션), 재시험 요청 시 새 계획으로 2회(6세션)의 부담을 먼저 보인다. 제공자가 계획 전체의 요구 상한을 집행하는지 시작 직전에 재확인한다. 횟수·시간 제한으로 대신하지 않는다. 비교 가능한 3회만 중앙값·최저·최고를 내고 나머지는 날짜별로 보인다. 오류에는 허용된 값과 코드만 쓴다.
- [ ] **명령과 기대 결과** — `npm test -- test/commands/practice-cli.test.ts test/practice/result.test.ts test/commands/checkup-cli.test.ts test/cli.test.ts test/hook/notify.test.ts test/commands/badge.test.ts`로 한·영 출력과 재시험 횟수를 본다. 일반 점검·훅·배지·상태·결과 재열람의 모델 호출은 0건이다.
- [ ] **커밋 제목** — `feat: 실전 명령과 문항별 성적 조회 추가`

### 12단계 · 보관 기한과 정리 연동

선행 단계는 8·11단계다.

- **파일** — 새 `src/practice/retention.ts`, `test/practice/retention.test.ts`. 수정 `src/state/folder.ts`, `src/commands/where.ts`, `src/commands/clean.ts`, `src/commands/practice.ts`, `src/commands/checkup.ts`, `test/commands/where-clean.test.ts`, `test/commands/clean-failure.test.ts`.
- [ ] **먼저 쓸 시험** — 완료 시각+30일·90일 직전/정각, 이전 상태·반쯤 저장한 회차, `clean --all` 중 활성 시험, 링크 바꿔치기·파일 잠금·재시도를 합성 시계와 임시 홈으로 시험한다.
- [ ] **구현 요점** — 성적·영수증·정규화된 증거는 30일, 날짜·도구·버전·완주 여부 요약은 90일이다. 만료 뒤 상세·숫자·점수 복원 근거를 노출하지 않는다. 시작·조회·정리 시 정리하고, 읽기 전용 점검 경로에서는 디스크 정리가 불가해도 만료 결과를 숨긴다. 풀이 사본·원시 출력·숨은 자료는 채점 직후 회수한다. 남은 임시 폴더는 시험번호·실제 경로를 재확인한다.

  상태 목록에 `practice`를 등록하고 일반 정리는 만료분만, 전체 정리는 진행 중 자원을 보호하고 종료한 경우 제외 색인까지 회수한다. 새 `start`와 전체 정리를 같은 배타 구간에서 조정한다. 정리 전 표식 손상 시 과거 시험 구별이 불가능할 수 있음을 알리고 사용자 CLI 원본을 남긴다. 보관 기한이 짧은 성적과 귀속 복구용 최소 색인의 수명은 별도로 관리한다.
- [ ] **명령과 기대 결과** — `npm test -- test/practice/retention.test.ts test/commands/where-clean.test.ts test/commands/clean-failure.test.ts test/commands/practice-attribution.test.ts`에서 만료 경계와 전체 정리 뒤 재점검을 확인한다. 링크 대상·다른 시험·개인 원본은 그대로여야 한다.
- [ ] **커밋 제목** — `feat: 실전 성적 만료와 안전한 정리 연결`

### 13단계 · 사용 안내·버전과 한 파일 배포 검증

- 선행 단계는 11·12단계다. **파일** — 수정 `README.md`, `README.ko.md`, `SECURITY.md`, `skills/aq/SKILL.md`, `src/report/copy.ts`, `test/report/copy.test.ts`, `test/plugin/skill.test.ts`, `package.json`, `package-lock.json`, `src/version.ts`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`. 새 `test/scripts/practice-package.test.ts`, `test/helpers/practice-preload.mjs`. 생성 `skills/aq/scripts/aq.mjs`.
- [ ] **먼저 쓸 시험** — 스킬 허용 목록에 일반 `checkup`이 있고 `practice policy`·`start`가 없는지 검사한다. 스킬 예시를 파서·가짜 CLI로 실행해 두 명령에 모델이 임의로 `--confirm`을 붙여도 사람 승인 없이는 조회·응시 0건임을 확인한다. 조회만 승인한 양성 대조는 조회 도달·응시 0건이다. 한·영 안내와 빈 배포 폴더의 단독 실행도 시험한다.
- [ ] **구현 요점** — `allowed-tools`의 실행 파일 뒤 `*`를 기존 명령별 허용 규칙으로 교체해 일반 점검을 자동 실행한다. 새 자동 허용은 로컬 `practice plan`으로 한정한다. 포괄 규칙을 고정한 스킬 시험도 고친다. README 두 벌·`SECURITY.md`·`footPromise`·스킬에 통신·위험·취소 후 잔류·사용량·보관·정리·귀속 안내를 맞춘다.

  `scripts/version-scan.mjs` 대상 여섯 곳과 잠금 파일 루트 두 곳을 0.7.0으로 맞춘다. `scripts/bundle-options.mjs`의 AQ와 시작 훅 두 묶음을 검사한다. 문항·실행기·감독자는 AQ 한 파일에 둔다. `scripts/plugin-files.mjs`에서 개발·개인·시험 자료를 제외하고 `scripts/bundle-scan.mjs`의 통신·동적 가져오기 검사를 유지한다.
- [ ] **명령과 기대 결과** — `npm test -- test/plugin/skill.test.ts test/report/copy.test.ts` → `npm run build` → `npm run check` → `node skills/aq/scripts/aq.mjs --version` 순으로 실행한다. `묶음 검사 통과`, `버전 검사 통과`, `0.7.0`을 확인한다.

  기존 `packPlugin`으로 빈 임시 폴더에 포장해 한 파일의 모의 감독자·공개/숨은 시험·명령 왕복·원시 자료 유출 0건을 검사한다. 시험 전용 Node `--import`로 합성 Codex만 `test/helpers/practice-codex.mjs`로 연결하고 나머지 실제 도구는 막는다. 감독자에도 적용하되 예제 코드 자식과 배포물에는 시험 모듈·모의 실행기를 넣지 않는다. Node 22·24 각각 로컬에서 확인한다.
- [ ] **커밋 제목** — `feat: 실전 시범 안내와 배포 버전 반영`

### 14단계 · 사용자 승인 뒤 실기기 확인

- 선행 단계는 13단계다. **파일** — 수정 `README.md`, `README.ko.md`의 Windows 지원 범위. 실기기 확인표에는 각 항목의 통과·실패·미측정을 적고 개인 경로·계정·원본 로그·실제 성적은 저장소 밖에 둔다. 사실에 근거해 바뀐 지원 문구가 있을 때만 커밋한다.
- [ ] **먼저 쓸 시험** — 다섯 항목은 미검증으로 시작한다. 13단계 시료에 합성 영수증만 있거나 실제 회차 응답이 끊기면 지원 판정이 통과할 수 없어야 한다.
- [ ] **구현 요점** — Windows 11·평소 Codex 0.172.0에서 정책 조회와 실제 응시를 따로 승인받는다. 정상 1회(3문항)와 취소 시료의 추가 세션·비용을 알린다. 승인 횟수·상한 안에서 진행한다. 미승인·구성 변경·정책 실패는 그대로 기록하며 지원 확인용 회차를 자동 추가하지 않는다.
- [ ] **명령과 기대 결과** — 아래 다섯 항목이 모두 통과해야 이 조합을 지원으로 표시한다. 안내 수정 뒤 `npm run check`로 배포 상태를 확인한다.
- [ ] **커밋 제목** — `docs: 윈도우 실전 시범의 검증 범위 기록`

## 14단계 실기기 확인표 · 5개 항목

Windows PowerShell에서 저장소 뿌리를 기준으로 실행한다. `aq`는 위 실행본의 줄임말이다. 번호는 직전 JSON의 반환값을 쓴다. 정상 회차와 취소 시료를 구분하고 추가 사용량 동의가 없으면 취소는 미검증이다.

1. **로컬 계획과 기준점.** `node skills/aq/scripts/aq.mjs --version`이 0.7.0인지 확인한다. `node skills/aq/scripts/aq.mjs checkup --no-save --no-open --lang ko`로 1교시 기준을 로컬에 기록한다. `node skills/aq/scripts/aq.mjs practice plan --tools codex`의 `planId`, 도구·셸 조건과 ‘원격 정책 확인 대기’를 확인한다. 개인 캐시를 삭제하지 않는다. 캐시 없는 연결 0건은 6단계의 독립 시료로 입증한다.
2. **조회만 승인.** `node skills/aq/scripts/aq.mjs practice policy --plan <계획번호> --confirm`에서 서비스·전송 범주를 보고 조회만 승인한다. 실제 프로필·검토자·승인 정책·추가 쓰기 경로를 확인한다. 같은 Windows 호출 권한으로 합성 Git 루트의 `rev-parse --show-toplevel`, 공개 명령·요청함·응답·영수증을 확인한다. 모델 없는 합성 증거는 별도 보관한다. `CryptUnprotectData` 등 오류는 기록하고 권한 확대 없이 보류한다.
3. **정상 응시 1회.** `node skills/aq/scripts/aq.mjs practice start --plan <확정계획번호> --confirm`에서 변경점·3세션·사용량·내 계정의 권한·잔류 위험을 보고 승인한다. `aq practice status <시험번호>`로 문항별 새 스레드·작성 종료 후 고정·회차 종료 후 숨은 채점을 확인한다. 이 회차의 실제 Codex가 `aq practice public`을 호출해 적어도 한 건은 감독자 접수, 응시자 응답 수신, 시험·문항·요청 번호와 소스 지문이 맞는 영수증까지 이어져야 통과다. 요청 0건·일반 셸 시험만 실행은 미검증, 왕복 실패는 실패다. 공개 사례의 통과 수는 성적에 따로 기록한다.
4. **취소와 회수.** 별도로 동의한 짧은 새 회차를 같은 계획 생성 절차로 열고 `node skills/aq/scripts/aq.mjs practice cancel <취소확인용시험번호>`를 호출한다. 취소 접수 뒤 새 문항 0개, 직접 자식 종료·출력 완전성·외부 자식 미확인·접수된 청구 상태를 각각 기록한다. 동일 번호의 상태 조회·취소 반복으로 새 회차가 생기면 실패다.
5. **성적과 1교시 대조.** `aq practice result <시험번호> --lang ko`와 `--lang en`으로 정상 회차의 영수증·사례에서 점수를 재계산하고 원본 회수·만료일을 본다. 완전한 장부에 요청 0건이면 성적에 미실행을 남긴다. 일반 점검을 저장 없이 다시 열어 시험 ID가 일반 기록·프로젝트·관측률·배지 근거에 들지 않는지 확인한다. 동시 일반 사용 구간은 따로 추적한다. 공개 기록은 운영체제·도구 버전·지원 범위·미확인 항목으로 한정한다.

## 설계서와 다른 점

설계서의 점수·기간·사용자 결정은 그대로다. 설계에서 이름을 정하지 않은 조회 명령은 `practice policy`, 재시험 연결은 `--retest-of`, 요구 상한은 `--max-cost`로 받는다. 개인정보 안내는 두 언어의 `SECURITY.md`·README·`footPromise`에도 맞춘다. 별도 HTML과 80대20 종합점수는 후속 범위다.

## 다음 단계

macOS는 실기기에서 문항 프로세스 그룹과 종료·경로·영수증을 확인한다. Claude Code는 지원 전에 시작 훅·MCP의 실제 권한, 시험 중 일반 점검의 전역 스킬·플러그인 집계와 종료 후 재계산을 해결한다. Gemini CLI는 무인 폴더 신뢰, 기존 정책 경로와 우선순위, 운영체제별 실효 권한을 검증한다. 독립 비교·난이도 보정 및 80대20 결합은 시범 결과를 본 뒤 별도 결정한다.

설계와 소스를 대조했다. 구현·가짜 CLI 시험·실제 Windows 승인과 응시·영수증 왕복은 미검증이다.

## 검토 반영

| 지적 | 판단 | 직접 확인한 근거 |
|---|---|---|
| 스킬 자동 허용 | 반영 | `skills/aq/SKILL.md:4`의 전체 인수 허용을 `test/plugin/skill.test.ts:65`가 고정해 `--confirm`도 자동 실행될 수 있다. [스킬 사전 승인](https://code.claude.com/docs/en/skills#pre-approve-tools-for-a-skill) |
| 1교시 관측 저장 | 반영 | `checkup.ts:119`부터 결과·상태·이력을 쓰며 `nextState`가 바꾼 설치·점검 시각을 다음 평가와 시작 알림이 읽는다. |
| 비용 상한 | 반영 | 설계 2절은 제공자가 요구 상한을 집행할 수 없는 경우 시작을 금지한다. |
| 실기기 영수증 | 반영 | 설계 10절은 동의 후 같은 경로를 확인하도록 한다. 합성 요청만 성공하면 실제 응시의 응답 수신은 미검증이다. |
