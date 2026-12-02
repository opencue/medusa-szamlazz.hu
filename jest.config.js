/** @type {import('jest').Config} */
export default {
  testEnvironment: "node",
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { useESM: true }],
  },
  extensionsToTreatAsEsm: [".ts"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.(js|mjs)$": "$1",
  },
  testMatch: ["**/__tests__/**/*.spec.ts"],
  collectCoverageFrom: ["src/lib/**/*.ts", "!src/lib/__tests__/**"],
}
