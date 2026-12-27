import { defineConfig } from "vitest/config";

export default defineConfig({
  // 파일을 많이 만드는 시험은 PC가 바쁘면 평소의 서른 배까지 걸려(0.2초가 6.1초) 기본 한도 5초를 넘겼다. 걸린 시간을 보는 시험은 제 안에서 따로 잰다
  test: { include: ["test/**/*.test.ts"], pool: "forks", testTimeout: 15_000 },
});
