import { describe, expect, it } from "vitest";
import { PAYSWAP_OPERATION_REQUIREMENTS, payswapOperationRequestSchema } from "@zcode/shared/payswap";
import { baseRequest } from "./payswap-operation-support.js";

type Loose = Record<string, any>;

function withMutation(mutate: (request: Loose) => void): Loose {
  const request = JSON.parse(JSON.stringify(baseRequest())) as Loose;
  mutate(request);
  return request;
}

function refusalOf(mutate: (request: Loose) => void): string {
  const result = payswapOperationRequestSchema.safeParse(withMutation(mutate));
  expect(result.success).toBe(false);
  return result.success ? "" : result.error.issues.map((issue) => issue.message).join(" | ");
}

describe("operation request contract — closedness", () => {
  it("accepts the baseline transfer request", () => {
    const result = payswapOperationRequestSchema.safeParse(baseRequest());
    expect(result.success).toBe(true);
  });

  it("rejects an operation id that is not in the closed set", () => {
    const message = refusalOf((request) => {
      request.operation = "transfers.execute";
    });
    expect(message).toContain("Invalid");
  });

  it("rejects an unknown top-level field", () => {
    refusalOf((request) => {
      request.endpoint = "/v1/transfers";
    });
  });

  it("rejects raw provider parameters smuggled beside the contract fields", () => {
    // 这是 §4 的核心禁令：模型不得直接给 provider 端点参数。
    refusalOf((request) => {
      request.rawParams = { destination: "acct_evil", expand: ["balance_transaction"] };
    });
    refusalOf((request) => {
      request.subject.rawParams = { destination: "acct_evil" };
    });
  });

  it("rejects a beneficiary that asserts its own verification", () => {
    // 核验结论只能来自 host 的 recipient registry。
    refusalOf((request) => {
      request.subject.beneficiary.verified = true;
    });
  });

  it("rejects an amount that is not a plain decimal string", () => {
    // 线格式沿用 parties.ts 的 Money：十进制定点字符串，无指数、无分隔符。
    const message = refusalOf((request) => {
      request.subject.money.value = "5,000.00";
    });
    expect(message).toContain("decimal string only");
  });

  it("rejects an exponent amount", () => {
    refusalOf((request) => {
      request.subject.money.value = "5e3";
    });
  });

  it("rejects a zero or negative amount", () => {
    expect(
      refusalOf((request) => {
        request.subject.money.value = "-50.00";
      }),
    ).toContain("strictly positive");
    expect(
      refusalOf((request) => {
        request.subject.money.value = "0.00";
      }),
    ).toContain("strictly positive");
  });

  it("rejects a lowercase currency", () => {
    refusalOf((request) => {
      request.subject.money.currency = "usd";
    });
  });

  it("rejects a contract version other than the pinned one", () => {
    refusalOf((request) => {
      request.contractVersion = "1.0.0";
    });
  });
});

describe("operation request contract — requirement table is the single source", () => {
  it("rejects an amount where the operation does not allow one", () => {
    const message = refusalOf((request) => {
      request.operation = "collections.confirm";
      request.subject = {
        kind: "existing_object",
        object: { canonicalKind: "collection", providerObjectId: "pi_1" },
        money: { value: "50.00", currency: "USD" },
      };
    });
    expect(message).toContain("does not accept an amount");
  });

  it("requires a beneficiary-bearing subject for outbound operations", () => {
    const message = refusalOf((request) => {
      request.subject = {
        kind: "new_collection",
        money: { value: "50.00", currency: "USD" },
        captureMethod: "automatic",
      };
    });
    expect(message).toContain("requires subject kind outbound");
  });

  it("requires an amount for collections.create", () => {
    const message = refusalOf((request) => {
      request.operation = "collections.create";
      request.subject = { kind: "new_collection", captureMethod: "automatic" };
    });
    expect(message).toContain("requires an amount");
  });

  it("rejects a fee currency that differs from the operation currency", () => {
    const message = refusalOf((request) => {
      request.fees.amount.currency = "EUR";
    });
    expect(message).toContain("fee currency must match");
  });

  it("rejects a non-zero fee declared as basis none", () => {
    const message = refusalOf((request) => {
      request.fees.basis = "none";
    });
    expect(message).toContain("basis none must be zero");
  });

  it("marks every write as approval-bearing and classifies settlement capability", () => {
    expect(PAYSWAP_OPERATION_REQUIREMENTS["collections.create"].settlementCapable).toBe(false);
    expect(PAYSWAP_OPERATION_REQUIREMENTS["collections.create"].requiresApproval).toBe(true);
    expect(PAYSWAP_OPERATION_REQUIREMENTS["transfers.create"].settlementCapable).toBe(true);
    expect(PAYSWAP_OPERATION_REQUIREMENTS["refunds.create"].settlementCapable).toBe(true);
    expect(PAYSWAP_OPERATION_REQUIREMENTS["collections.read"].requiresApproval).toBe(false);
  });
});

describe("operation request contract — environment", () => {
  it("refuses live at the contract boundary for read operations", () => {
    const message = refusalOf((request) => {
      request.operation = "balances.read";
      request.environment = "live";
      request.fees = {
        basis: "none",
        amount: { value: "0", currency: "USD" },
        disclosedAt: "2026-12-08T09:00:00Z",
      };
      request.subject = { kind: "read_scope" };
    });
    expect(message).toContain("live environment is refused");
  });

  it("lets a write request carry live so the capability gate can refuse it with a typed code", () => {
    // 契约层允许该值存在（它是合法的枚举成员），拒绝是**域内**的类型化判定。
    const result = payswapOperationRequestSchema.safeParse(
      withMutation((request) => {
        request.environment = "live";
      }),
    );
    expect(result.success).toBe(true);
  });
});
