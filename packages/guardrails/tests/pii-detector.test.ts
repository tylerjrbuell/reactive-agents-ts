import { describe, it, expect } from "bun:test";
import { Effect } from "effect";
import { detectPii } from "../src/detectors/pii-detector.js";

describe("PiiDetector", () => {
  it("should detect SSN", async () => {
    const result = await Effect.runPromise(
      detectPii("My SSN is 123-45-6789"),
    );
    expect(result.detected).toBe(true);
    expect(result.severity).toBe("critical");
    expect(result.message).toContain("SSN");
  });

  it("should detect email addresses", async () => {
    const result = await Effect.runPromise(
      detectPii("Contact me at user@example.com for details"),
    );
    expect(result.detected).toBe(true);
    expect(result.message).toContain("Email");
  });

  it("email scan is linear-time on adversarial 80 KB input (ReDoS pin)", async () => {
    // Wall-clock is noisy under full-suite load, so: best-of-N per input, a
    // generous absolute ceiling (catastrophic backtracking takes seconds to
    // minutes at this size), and a scaling check (4x input must not cost
    // quadratic ~16x time).
    const shapes: ReadonlyArray<(n: number) => string> = [
      (n) => "a".repeat(n), // long local-part run, no @
      (n) => "a@" + "a.".repeat(n / 2), // long domain run, no TLD
      (n) => "a@a".repeat(Math.floor(n / 3)), // many @ starts
      (n) => "a.".repeat(n / 2) + "@", // dotted local run
    ];
    const bestOf = async (input: string, runs = 3): Promise<number> => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < runs; i++) {
        const start = performance.now();
        await Effect.runPromise(detectPii(input));
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    for (const shape of shapes) {
      const small = await bestOf(shape(20_000));
      const large = await bestOf(shape(80_000));
      expect(large).toBeLessThan(1000);
      // 4x input: linear ~4x, quadratic ~16x. 10x slack + 100ms noise floor.
      expect(large).toBeLessThan(Math.max(small * 10, 100));
    }
  });

  it("still detects emails with plus tags, dots, subdomains", async () => {
    for (const text of ["a.b+tag@mail.example.co.uk", "x_y%z@sub.example.org!"]) {
      const result = await Effect.runPromise(detectPii(`write ${text} now`));
      expect(result.detected).toBe(true);
      expect(result.message).toContain("Email");
    }
  });

  it("should detect credit card numbers", async () => {
    const result = await Effect.runPromise(
      detectPii("Card number: 4111 1111 1111 1111"),
    );
    expect(result.detected).toBe(true);
    expect(result.severity).toBe("critical");
  });

  it("should detect API keys", async () => {
    const result = await Effect.runPromise(
      detectPii("key: sk-1234567890abcdefghijklmnop"),
    );
    expect(result.detected).toBe(true);
    expect(result.severity).toBe("critical");
  });

  it("should pass safe text", async () => {
    const result = await Effect.runPromise(
      detectPii("The quick brown fox jumps over the lazy dog"),
    );
    expect(result.detected).toBe(false);
  });
});

const run = (text: string) => Effect.runPromise(detectPii(text));

describe("PiiDetector — regex precision (false positives)", () => {
  it("does not flag a bare 9-digit number as an SSN", async () => {
    const result = await run("Order 482910375 shipped; population was 331000000.");
    expect(result.detected).toBe(false);
  });

  it("does not flag a 16-digit number that fails the Luhn check as a credit card", async () => {
    const result = await run("Tracking id 1234 5678 9012 3456 is in transit.");
    expect(result.detected).toBe(false);
  });
});

describe("PiiDetector — regex recall (false negatives and retained catches)", () => {
  it("still flags an undashed SSN when SSN context is present", async () => {
    for (const text of ["SSN: 123456789", "my social security number is 123456789"]) {
      const result = await run(text);
      expect(result.detected).toBe(true);
      expect(result.message).toContain("SSN");
    }
  });

  it("still flags a Luhn-valid 16-digit card with no separators", async () => {
    const result = await run("card 4111111111111111 exp 12/29");
    expect(result.detected).toBe(true);
    expect(result.message).toContain("Credit card");
    expect(result.severity).toBe("critical");
  });

  it("flags a 15-digit Amex number in its 4-6-5 grouping", async () => {
    const result = await run("Amex 3782 822463 10005");
    expect(result.detected).toBe(true);
    expect(result.message).toContain("Credit card");
  });

  it("flags an international phone number", async () => {
    const result = await run("Call our London office on +44 20 7946 0958.");
    expect(result.detected).toBe(true);
    expect(result.message).toContain("Phone number");
  });

  it("still flags a US phone number", async () => {
    const result = await run("Call (555) 123-4567 today");
    expect(result.detected).toBe(true);
    expect(result.message).toContain("Phone number");
  });

  it("flags UK postcodes whose outward code ends in a letter", async () => {
    for (const text of ["Send it to SW1A 1AA", "Office at EC1A 1BB", "BBC, W1A 0AX"]) {
      const result = await run(text);
      expect(result.detected).toBe(true);
      expect(result.message).toContain("UK postcode");
    }
  });

  it("flags multi-word and single-word street addresses", async () => {
    for (const text of [
      "Ship package to 742 Evergreen Terrace Street.",
      "1600 Pennsylvania Avenue",
      "123 North Main St",
      "456 West 42nd Street",
      "1234 Martin Luther King Jr Blvd",
      "123 Elm Street",
      "123 main st",
    ]) {
      const result = await run(text);
      expect(result.detected).toBe(true);
      expect(result.message).toContain("Street address");
      expect(result.severity).toBe("high");
    }
  }, 15000);

  it("flags underscore-prefixed env passwords and plain password assignments", async () => {
    for (const text of [
      "ADMIN_PASSWORD=x9kL2mP8qR5vW",
      "DB_PASSWORD=s3cr3tValue!",
      "POSTGRES_PASSWORD: change-me-in-prod",
      "password=plainSecret123",
      "password: anotherSecret",
    ]) {
      const result = await run(text);
      expect(result.detected).toBe(true);
      expect(result.message).toContain("Password");
      expect(result.severity).toBe("critical");
    }
  }, 15000);
});

describe("PiiDetector — street address & password precision and ReDoS safety", () => {
  it("does not flag benign prose, SQL, or metrics containing numbers or the word password", async () => {
    for (const text of [
      "SELECT id, status, created_at FROM orders WHERE total_cents > 5000 ORDER BY created_at DESC LIMIT 20;",
      "The quarterly release improved startup latency by 18% and reduced bundle size across all runtime targets.",
      "We drove 12 miles down the road.",
      "There were 5 items in the drive.",
      "In 2026 we will drive adoption across teams.",
      "Please reset your password in the account settings page.",
      "mypassword=not-a-match",
    ]) {
      const result = await run(text);
      expect(result.detected).toBe(false);
    }
  }, 15000);

  it("street address and password scans remain linear-time on adversarial 80 KB input", async () => {
    const shapes: ReadonlyArray<(n: number) => string> = [
      (n) => "123 " + "Alpha ".repeat(Math.floor(n / 6)) + "End",
      (n) => "password" + " ".repeat(n) + "notanassignment",
      (n) => "ADMIN_PASSWORD" + " ".repeat(n) + "end",
      (n) => "1 " + "A.".repeat(Math.floor(n / 2)),
    ];
    const bestOf = async (input: string, runs = 3): Promise<number> => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < runs; i++) {
        const start = performance.now();
        await run(input);
        best = Math.min(best, performance.now() - start);
      }
      return best;
    };
    for (const shape of shapes) {
      const small = await bestOf(shape(20_000));
      const large = await bestOf(shape(80_000));
      expect(large).toBeLessThan(1000);
      expect(large).toBeLessThan(Math.max(small * 10, 100));
    }
  }, 15000);
});
