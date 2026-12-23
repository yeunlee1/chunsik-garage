// 설치된 플러그인 그림과 시험 로직을 한 파일에 담아 인터넷 없이도 사용할 수 있게 한다.
import type { Lang } from "../core/copy/lang.ts";
import type { ReportArt } from "../report/assets.ts";
import { studioApp } from "./app.ts";
import { studioEngine } from "./engine.ts";
import { jobExercise, jobsFor } from "./jobs.ts";

const styles = `
*{box-sizing:border-box}
:root{--ink:#152c3a;--teal:#006858;--mint:#ddf3e8;--line:#d6e1df;--muted:#49616c;--warm:#ffe2b1;color:var(--ink);background:#fbfaf6;font:16px/1.6 system-ui,"Malgun Gothic",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
body{max-width:1140px;margin:auto;padding:0 36px}
header,nav,.row,.setup,#start,.resume,.hero,.record{display:flex;align-items:center;justify-content:space-between;gap:16px}
header{padding:19px 0 24px}nav{gap:8px}
button,input,textarea{font:inherit;color:inherit;min-width:0;max-width:100%}
button,summary{font-weight:700;cursor:pointer}
button,input,textarea,.option{border:1px solid var(--line);border-radius:12px;background:white;padding:10px 16px}
button{min-height:46px;transition:background .16s,border-color .16s;line-height:1.35}
button:disabled{cursor:default;background:#536974}
button:not(:disabled):hover,.option:hover{border-color:var(--teal);background:#e8f5ef;color:var(--ink)}
button:focus-visible,summary:focus-visible,input:focus-visible,textarea:focus-visible,.scroll:focus-visible{outline:3px solid #0573aa;outline-offset:3px}
#home,#lang{display:flex;align-items:center;background:none;border:none;gap:10px}
#home{font-size:20px;letter-spacing:-.04em;padding:0;text-align:left}
.face,.scene{filter:brightness(1.1) contrast(1.05);mix-blend-mode:multiply}.face{width:44px;height:44px;object-fit:contain}
h1,h2,h3,p{margin:0}h1,h2,h3{line-height:1.3;letter-spacing:-.04em;text-wrap:balance}
h1{font-size:clamp(30px,4vw,45px);margin:10px 0 18px;outline:none}h2{font-size:23px}h3{font-size:19px}
p,.heading span,#foot,#copied{color:var(--muted);font-size:15px}p{margin-top:8px}
.eyebrow{color:var(--teal);font-weight:800;font-size:14px;letter-spacing:.02em}
.hero{position:relative;isolation:isolate;overflow:hidden;border-radius:26px;background:#e1f3eb;padding:32px 5%;min-height:264px}
.hero:before{content:"";position:absolute;z-index:-1;inset:0 0 0 61%;background:radial-gradient(#8ac4b9 1px,transparent 1px) 0 0/17px 17px;mask-image:linear-gradient(90deg,transparent,black)}
.hero>div{max-width:66%}.hero p{font-size:16px}.scene{position:absolute;width:31%;right:4%;max-height:115%;object-fit:contain;z-index:-1}
.heading{margin:30px 0 14px;flex-wrap:wrap;gap:6px}
.roles{display:grid;grid-template-columns:repeat(5,1fr);gap:12px}
.roles button{display:flex;align-items:center;gap:12px;padding:17px 14px;text-align:left;border-radius:16px}
svg{stroke:currentColor;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round;fill:none;background:var(--mint);border-radius:12px;color:var(--teal);width:42px;height:42px;padding:9px;flex:none}
.roles :nth-child(3n+2) svg{background:#fff0d8;color:#99460c}
.roles :nth-child(3n) svg{background:#e9edff;color:#46499b}
.roles [aria-pressed=true],.steps [aria-current=step],.option:has(:checked){border-color:var(--teal);box-shadow:inset 0 0 0 1px var(--teal);background:#f0fcf6}
.panel,.record{background:white;padding:26px;border:1px solid var(--line);border-radius:20px;margin:18px 0;min-width:0}
.setup{margin-bottom:8px}.setup p,.resume p{margin-top:3px}
#start{align-items:flex-end;flex-shrink:0}label{display:block;font-size:15px;font-weight:700}input,textarea{display:block;width:100%;margin-top:6px;font-weight:400;line-height:1.6}
input{height:48px}textarea{resize:vertical;min-height:88px}textarea[hidden]{display:none}
.primary{background:var(--teal);color:white;min-height:48px;border-color:transparent;padding-inline:24px;flex-shrink:0}
.primary:not(:disabled):hover{background:#00493e;color:white}
.note,#foot{font-size:14px}#foot{padding:19px 0 28px;border-top:1px solid var(--line);margin-top:32px}
.panel>button,.panel>label,.panel>form,form button,details,#manual{margin-top:16px}#start,#start button,.resume>button{margin-top:0}
#copied{margin-inline:12px}
summary{padding:11px 0;color:var(--teal)}
details.panel summary{padding:0}details.panel[open] summary{margin-bottom:20px}
pre,.why{padding:16px;background:#f3f6f7;border-radius:12px;white-space:pre-wrap;overflow-wrap:anywhere}
pre{font:inherit;font-size:14px;max-height:330px;overflow:auto}
#error,#notice{color:#963912;font-weight:700}#notice:not(:empty){padding:12px 16px;background:#fff0d8;border-radius:12px;margin-bottom:20px}
.steps{display:grid;grid-template-columns:repeat(8,1fr);gap:6px}.steps button{padding:6px}
.split{display:grid;grid-template-columns:1fr 1fr;gap:18px;align-items:start}.split h2{font-size:20px;margin:10px 0}
.option{display:flex;align-items:center;cursor:pointer;gap:10px;margin-top:10px;font-weight:500;padding:12px}
.option input{margin:0;width:18px;height:18px;flex:none;accent-color:var(--teal)}
.scroll{overflow:auto}.scroll th:first-child{white-space:nowrap}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:15px;font-variant-numeric:tabular-nums;overflow-wrap:break-word}
th,td{padding:10px 6px;text-align:center;border-bottom:1px solid var(--line)}thead{background:#eef5f3}
tbody+tbody{border-top:3px solid var(--teal)}
.marks{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.marks>div{display:flex;flex-direction:column;justify-content:space-between;background:#e2ebf3;border-radius:18px;padding:25px;font-weight:700}
.marks>div:nth-child(2){background:var(--mint)}.marks>div:last-child{background:var(--warm)}
.marks strong{display:block;font-size:38px;line-height:1.2;margin-top:8px}small{font-size:16px}
article{padding:18px 0;border-bottom:1px solid var(--line);margin-bottom:16px}article>div{font-size:14px;color:var(--muted)}
.record{width:100%;margin:10px 0;text-align:left}
@media(max-width:990px){
.roles{grid-template-columns:repeat(5,1fr);gap:8px}.roles button{flex-direction:column;justify-content:flex-start;font-size:15px;text-align:center;padding:12px 6px;gap:6px}
.setup{align-items:start;flex-direction:column}#start,#start label{width:100%}.split{grid-template-columns:1fr;gap:0}.split .panel{margin-bottom:0}
}
@media(max-width:680px){
body{padding:0 16px}header{padding:12px 0 16px;gap:4px}#home{font-size:16px;gap:4px}.face{width:32px;height:32px}
nav{gap:0;flex-shrink:0}nav button{padding:8px 10px;font-size:14px}
.hero{padding:22px 18px;min-height:0;border-radius:20px}.hero>div{max-width:none}.hero h1{font-size:clamp(20px,5.7vw,30px);margin:12px 0 22px;max-width:73%}
.hero .eyebrow{font-size:12px}.hero p{font-size:14px;max-width:94%}.scene{right:1%;width:30%;top:13%}
.heading{margin-top:22px}h2{font-size:20px}.heading span{font-size:13px}
.roles{grid-template-columns:repeat(2,1fr)}.roles button{flex-direction:row;padding:10px 8px;text-align:left;gap:8px;font-size:14px}.roles svg{width:34px;height:34px;padding:7px}
.panel,.record{padding:17px;border-radius:16px}.record,.resume,#start{flex-direction:column;align-items:start;gap:10px}
.primary{width:100%}#print{flex:none}.actions .primary{width:auto}.actions{flex-wrap:wrap}
.steps{grid-template-columns:repeat(4,1fr)}.marks{gap:6px}.marks>div{padding:14px 7px;font-size:13px;text-align:center;border-radius:12px}
.marks strong{font-size:26px}small{font-size:12px}table{font-size:13px}th,td{padding:9px 4px}
#copied{display:block;text-align:center;margin-top:8px}
}
@media(max-width:365px){
.hero{padding:16px 12px}.hero h1{max-width:76%}.scene{width:27%;top:18%}
.roles button{padding:8px 6px;gap:6px}.roles svg{width:28px;height:28px;padding:5px}
.scroll th,.scroll td{padding:9px 2px}.scroll th{font-size:12px}
}
@media(prefers-reduced-motion:reduce){button{transition:none}}
@media print{header,.actions,#foot{display:none}.panel,article{break-inside:avoid}details.panel{break-inside:auto}body{padding:0}}
`;
export function studioHtml(lang: Lang, {face,scene}: ReportArt): string {
  const inputs = [{ko:jobsFor("ko"),en:jobsFor("en")},lang,{face,scene}].map(x => JSON.stringify(x).replaceAll("<","\\u003c"));
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${lang==="ko" ? "직군별 실전 시험" : "Role practice"}</title><style>${styles}</style></head>
<body><header id="header"></header><div id="notice" role="alert"></div>
<main id="main"><noscript>${lang==="ko" ? "시험을 진행하려면 JavaScript를 켜주세요." : "Enable JavaScript to start."}</noscript></main><footer id="foot"></footer>
<script>(${studioApp.toString()})((${studioEngine.toString()})(${jobExercise.toString()}),${inputs.join(",")});</script></body></html>`;
}
