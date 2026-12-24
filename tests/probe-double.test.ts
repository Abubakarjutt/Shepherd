import { expect, test } from "bun:test";
const double = (n: number) => n * 2;
test("doubles", () => expect(double(2)).toBe(4));
