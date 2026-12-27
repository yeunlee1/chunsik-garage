// 직군별 두 과제의 실제 판단 기준과 산출물, 검증 예제를 정의한다. 각 언어의 수치와 계산은 공유한다.
import type { Lang } from "../core/copy/lang.ts";

export type Job = {
  id: string;
  name: string;
  topics: [string, string];
  item: string;
  fields: [string, string];
  metric: string;
  formula: "ratio" | "total" | "difference";
  lower: boolean;
  limits: [number, number];
  rule: string;
  quantity: string;
  deliverable: string;
};

export function jobsFor(lang: Lang): Job[] {
  const t = (ko: string, en: string) => lang === "ko" ? ko : en;
  return [
    {
      id: "dev", name: t("개발", "Engineering"), topics: [t("작업 큐 재시도", "Retry a job queue"), t("동기화 재시도", "Retry a sync")],
      item: t("작업", "Job"), fields: [t("기존 시도", "Prior attempts"), t("추가 시도", "New attempts")],
      metric: t("총 시도 횟수", "Total attempts"), formula: "total", lower: true, limits: [5, 7],
      rule: t("사전 확인 완료는 일시 오류로 확인됐다는 뜻이다. 시도 한도 안의 일시 오류만 다시 큐에 넣는다.", "A completed precheck confirms a transient error. Requeue only these jobs within the attempt budget."),
      quantity: t("처리 시간(초)", "Runtime (s)"), deliverable: t("재시도할 작업과 추가 처리 시간", "Retry list and extra runtime"),
    },
    {
      id: "marketing", name: t("마케팅", "Marketing"), topics: [t("검색 광고 증액", "Search ad budget"),t("영상 광고 증액", "Video ad budget")],
      item: t("광고", "Ad"), fields: [t("구매 수", "Purchases"), t("클릭 수", "Clicks")],
      metric: t("구매 전환율(%)", "Conversion (%)"), formula: "ratio", lower: false, limits: [8, 12],
      rule: t("추적 검증을 마치고 구매 전환율 기준을 충족한 광고만 증액한다.", "Increase spend only for ads with verified tracking that meet the conversion target."),
      quantity: t("증액(만원)", "Increase (10k KRW)"), deliverable: t("증액할 광고와 추가 예산", "Selected ads and incremental budget"),
    },
    {
      id: "design", name: t("디자인", "Design"), topics: [t("모바일 카드 배치", "Mobile cards"),t("태블릿 배너 배치", "Tablet banners")],
      item: t("시안", "Layout"), fields: [t("본문 너비", "Body width"), t("좌우 여백 합", "Both margins")],
      metric: t("전체 너비(px)", "Outer width (px)"), formula: "total", lower: true, limits: [360, 720],
      rule: t("브랜드 검수가 끝나고 화면 너비에 맞는 시안만 내보낸다. 여백은 이미 양쪽을 합친 값이다.", "Export brand-approved layouts that fit the screen. The margin column already includes both sides."),
      quantity: t("이미지 수", "Images"), deliverable: t("내보낼 시안과 이미지 수", "Layouts and images to export"),
    },
    {
      id: "product", name: t("서비스 기획", "Product"), topics: [t("신기능 출시 판정", "Feature release"),t("개편안 출시 판정", "Redesign release")],
      item: t("기능", "Feature"), fields: [t("검수 항목", "Checks"), t("통과 항목", "Passed")],
      metric: t("미통과 수", "Unpassed checks"), formula: "difference", lower: true, limits: [2, 3],
      rule: t("필수 정책 승인이 끝났고 미통과 검수 항목이 허용 범위인 기능만 출시한다.", "Release features with policy approval and no more unresolved checks than allowed."),
      quantity: t("작업량(시간)", "Effort (h)"), deliverable: t("출시 목록과 필요 작업 시간", "Release list and work hours"),
    },
    {
      id: "office", name: t("사무·행정", "Office"), topics: [t("출장 정산", "Travel claims"),t("교육비 정산", "Training claims")],
      item: t("신청", "Claim"), fields: [t("기지급액", "Already paid"), t("추가 신청액", "New claim")],
      metric: t("누적액(만원)", "Cumulative (10k KRW)"), formula: "total", lower: true, limits: [40, 60],
      rule: t("영수증 검수를 통과하고 누적 한도 안에 있는 신청만 정산한다.", "Process claims only with verified receipts and under the cumulative limit, including the limit itself."),
      quantity: t("증빙 장수", "Receipts"), deliverable: t("정산 목록과 보관할 증빙 장수", "Claims and receipts to archive"),
    },
    {
      id: "sales", name: t("영업", "Sales"), topics: [t("거래처 견적 검토", "Account quotes"),t("납품 계약 검토", "Supply contracts")],
      item: t("거래", "Deal"), fields: [t("제안가", "Offer"), t("원가", "Cost")],
      metric: t("예상 이익(만원)", "Projected margin (10k KRW)"), formula: "difference", lower: false, limits: [25, 35],
      rule: t("납기 확인을 마치고 예상 이익 기준을 충족하는 거래만 제안한다.", "Propose only deals with a confirmed delivery date and sufficient projected margin."),
      quantity: t("납품 수량", "Units"), deliverable: t("제안할 거래와 납품 수량", "Deals and delivery volume"),
    },
    {
      id: "shop", name: t("쇼핑몰 운영", "E-commerce"), topics: [t("당일 출고", "Same-day shipping"),t("예약 주문 출고", "Pre-order shipping")],
      item: t("상품", "Product"), fields: [t("재고", "Stock"), t("기예약 수량", "Reserved")],
      metric: t("가용 재고", "Available stock"), formula: "difference", lower: false, limits: [12, 16],
      rule: t("결제 확인을 마쳤고 가용 재고가 최소 수량을 채우는 상품만 출고한다.", "Dispatch products only after payment verification and with sufficient available stock."),
      quantity: t("포장 상자 수", "Boxes"), deliverable: t("출고 상품과 포장 상자 수", "Products and packing boxes"),
    },
    {
      id: "management", name: t("경영", "Management"), topics: [t("신규 사업 선별", "New initiatives"),t("지역 확장 심사", "Regional expansion")],
      item: t("사업", "Project"), fields: [t("기대 순이익", "Expected net profit"), t("투입 비용", "Investment")],
      metric: t("비용 대비 수익률(%)", "Return on cost (%)"), formula: "ratio", lower: false, limits: [15, 20],
      rule: t("인력 확보가 끝났고 비용 대비 기대 순이익이 목표에 이르는 사업만 추진한다.", "Proceed only with staffed projects whose expected net profit divided by cost reaches the target."),
      quantity: t("투입 인원", "Staff"), deliverable: t("추진 사업과 투입 인원", "Projects and staffing"),
    },
    {
      id: "data", name: t("데이터 분석", "Data analysis"), topics: [t("표본 품질 점검", "Sample audit"),t("설문 품질 점검", "Survey audit")],
      item: t("표본", "Sample"), fields: [t("결측 수", "Missing"), t("전체 수", "Total")],
      metric: t("결측률(%)", "Missing share (%)"), formula: "ratio", lower: true, limits: [6, 9],
      rule: t("중복 제거를 마치고 결측률 허용 기준을 지킨 표본만 분석에 포함한다.", "Include only deduplicated samples within the allowed missing rate."),
      quantity: t("검토 시간(분)", "Review (min)"), deliverable: t("분석할 표본과 검토 시간 합계", "Samples and total review time"),
    },
    {
      id: "everyday", name: t("일상·일반", "Everyday"), topics: [t("주말 여행 일정", "Weekend itinerary"),t("당일 나들이 일정", "Day-trip itinerary")],
      item: t("코스", "Route"), fields: [t("이동 시간", "Travel time"), t("체험 시간", "Activity time")],
      metric: t("총 소요 시간(분)", "Total minutes"), formula: "total", lower: true, limits: [240, 180],
      rule: t("예약 가능한 코스 중 이동과 체험을 합쳐 허용 시간 안에 끝나는 코스만 후보로 남긴다.", "Shortlist bookable routes that fit within the time limit including travel and activities."),
      quantity: t("답사 비용(만원)", "Visit (10k KRW)"), deliverable: t("후보 코스와 사전 답사 비용", "Routes and scouting costs"),
    },
  ];
}

// 같은 직군을 연달아 풀어도 앞서 본 숫자로 8번을 맞힐 수 없도록 검산 자료를 바꾼다.
export function jobExercise(id: string, form: 0 | 1, lang: Lang, v: number) {
  const t = (ko:string,en:string) => lang==="ko" ? ko : en;
  const task = (text:string, answer:number, formula:string) => ({ text, answer, why:formula+" = "+answer });
  switch (id) {
    case "dev": {
      const n = (form ? 3 : 2) + 2*v;
      return task(t(`첫 재시도 전에 ${n}초를 기다리고 이후 매번 대기 시간을 두 배로 늘린다. 네 번째 재시도 직전의 대기까지 포함한 네 번의 대기 시간 합계는 몇 초인가?`,
        `Wait ${n} seconds before the first retry and double each delay. Total seconds for four waits, including the delay before retry four?`),
        n*15, [n,n*2,n*4,n*8].join(" + "));
    }
    case "marketing": {
      const spend = form ? 80 : 60, refund = form ? 40 : 30;
      const sales = (form ? 360 : 240) + spend*v/10;
      return task(t(`광고비 ${spend}만원, 매출 ${sales}만원 중 ${refund}만원 환불. 환불 차감 매출을 광고비로 나눈 광고 수익률은 몇 %인가?`,
        `Ad spend ${spend}, sales ${sales}, refunds ${refund}. What is sales after refunds divided by spend, in percent?`),
        (sales-refund)*100/spend, `(${sales} − ${refund}) ÷ ${spend} × 100`);
    }
    case "design": {
      const cols=form ? 4 : 3, width=(form ? 720 : 360)+cols*2*v, margin=form ? 24 : 16, gap=form ? 16 : 8;
      return task(t(`폭 ${width}px, 좌우 여백 각 ${margin}px, 열 간격 ${gap}px인 ${cols}열 그리드의 한 열 너비는 몇 px인가?`,
        `A ${width}px grid has ${margin}px margins per side and ${cols} columns with ${gap}px gaps. Width of one column in px?`),
        (width-2*margin-gap*(cols-1))/cols, `(${width} − ${2*margin} − ${gap*(cols-1)}) ÷ ${cols}`);
    }
    case "product": {
      const start = form ? 2 : 3, a = form ? 5 : 6+v, b = form ? 7+v : 4, end = form ? 3 : 2;
      return task(t(`기획 ${start}일 뒤 구현 ${a}일과 문서 작업 ${b}일을 동시에 시작한다. 둘 다 끝나고 검수 ${end}일이면 총 최소 며칠인가?`,
        `After ${start} days of planning, implementation (${a} days) and documentation (${b} days) start together. Review takes ${end} days after both. Minimum total days?`),
        start+Math.max(a,b)+end, `${start} + max(${a}, ${b}) + ${end}`);
    }
    case "office": {
      const n=(form ? 95 : 86)+v, a=form ? 15 : 12, b=form ? 8 : 9, both=form ? 3 : 4;
      return task(t(`정산표 ${n}행 중 취소 ${a}행, 중복 ${b}행, 둘 다 해당하는 ${both}행을 확인했다. 취소와 중복을 빼면 몇 행인가?`,
        `Of ${n} claims, ${a} are cancelled, ${b} duplicates, and ${both} both. How many remain after excluding either?`),
        n-a-b+both, `${n} − ${a} − ${b} + ${both}`);
    }
    case "sales": {
      const a=(form ? 300 : 200)+v*10, b=form ? 150 : 100, p=form ? 30 : 40, q=form ? 60 : 80;
      return task(t(`신규 제안 ${a}만원의 수주 확률은 ${p}%, 갱신 ${b}만원의 확률은 ${q}%다. 확률을 적용한 합계는 몇 만원인가?`,
        `A new offer worth $${a} has a ${p}% chance and a $${b} renewal a ${q}% chance. Combined expected value in dollars?`),
        (a*p+b*q)/100, `(${a} × ${p} + ${b} × ${q}) ÷ 100`);
    }
    case "shop": {
      const size=form ? 5 : 4, n=(form ? 34 : 23)+size*v, faulty=form ? 6 : 5;
      return task(t(`입고 ${n}개 중 불량 ${faulty}개를 빼고 나머지를 ${size}개씩 한 묶음으로 판매한다. 완성되는 묶음은 몇 개인가?`,
        `Of ${n} arrivals, ${faulty} are faulty. Pack the rest in sets of ${size}. How many complete sets?`),
        Math.floor((n-faulty)/size), `floor((${n} − ${faulty}) ÷ ${size})`);
    }
    case "management": {
      const price=form ? 18 : 15, cost=(form ? 840 : 720)+(price-6)*v;
      return task(t(`고정비 ${cost}만원, 개당 판매가 ${price}만원, 변동비 6만원이다. 손익분기점은 몇 개인가?`,
        `Fixed cost ${cost}, price ${price} and variable cost 6 per unit. Break-even units?`),
        cost/(price-6), `${cost} ÷ (${price} − 6)`);
    }
    case "data": {
      const a=form ? 50 : 20, b=form ? 150 : 80, x=form ? 15 : 10, y=form ? 25+v*2 : 15+v;
      return task(t(`한 집단 ${a}명 중 ${x}명, 다른 집단 ${b}명 중 ${y}명이 응답했다. 두 집단을 합친 응답률은 몇 %인가?`,
        `${x} of ${a} in one group and ${y} of ${b} in another responded. Combined response rate in percent?`),
        (x+y)*100/(a+b), `(${x} + ${y}) ÷ (${a} + ${b}) × 100`);
    }
    case "everyday": {
      const start=form ? "10:20" : "09:35", end=form ? "14:15" : "13:10";
      const duration=form ? 235 : 215, ride=(form ? 75 : 85)+v, meal=form ? 55 : 45;
      return task(t(`${start} 출발, 이동 ${ride}분, 식사 ${meal}분 후 ${end} 예약까지 몇 분이 남는가?`,
        `Leave at ${start}, travel ${ride} minutes and eat for ${meal} minutes. Minutes left before a ${end} booking?`),
        duration-ride-meal, `${duration} − ${ride} − ${meal}`);
    }
    default: throw new Error("unknown_job");
  }
}
