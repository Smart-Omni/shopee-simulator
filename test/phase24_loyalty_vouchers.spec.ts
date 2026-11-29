import { app } from "../src/index";
import { prisma } from "../src/common/prisma";
import { calculateHmacSha256, buildBaseString } from "../src/common/utils/crypto";
import * as http from "http";

const PARTNER_ID = 1001141;
const PARTNER_KEY = "shopee_mock_secret_key_2026";
const SHOP_ID = 727720655;

let server: http.Server;
let baseUrl = "";
let accessToken = "";

function assert(condition: any, message: string) {
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    throw new Error(`FAILED: ${message}`);
  }
  console.log(`  ✓ ${message}`);
}

async function request(path: string, options: { method?: string; body?: any } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json" },
    body: options.body ? JSON.stringify(options.body) : undefined,
    redirect: "manual"
  });
  return res.json() as Promise<any>;
}

function makeSignedUrl(path: string, extra: Record<string, any> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const baseStr = buildBaseString(PARTNER_ID, path, now, accessToken, SHOP_ID);
  const sign = calculateHmacSha256(PARTNER_KEY, baseStr);
  const query = new URLSearchParams({
    partner_id: String(PARTNER_ID),
    timestamp: String(now),
    access_token: accessToken,
    shop_id: String(SHOP_ID),
    sign
  });
  for (const [k, v] of Object.entries(extra)) {
    query.set(k, String(v));
  }
  return `${path}?${query.toString()}`;
}

async function ensureToken() {
  const now = new Date();
  let shop = await prisma.shop.findUnique({ where: { shopId: BigInt(SHOP_ID) } });
  if (!shop || !shop.accessToken || (shop.accessTokenExpiresAt && shop.accessTokenExpiresAt < new Date(now.getTime() + 60_000))) {
    shop = await prisma.shop.update({
      where: { shopId: BigInt(SHOP_ID) },
      data: {
        accessToken: "mock_test_token_loyalty_2026",
        accessTokenExpiresAt: new Date(now.getTime() + 14400 * 1000)
      }
    });
  }
  accessToken = shop.accessToken!;
}

async function run() {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as any;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const suffix = `${Date.now().toString(36).toUpperCase()}`.slice(-3);
  const code = `L${suffix}9`.slice(0, 5);
  const uncappedCode = `U${suffix}8`.slice(0, 5);
  const createdVoucherIds: bigint[] = [];
  let createdOrderSn: string | null = null;

  try {
    console.log("\n=======================================================");
    console.log("PHASE 24: LOYALTY PRIVATE VOUCHERS & SINGLE-USE REDEMPTION");
    console.log("=======================================================\n");

    await ensureToken();

    const product = await prisma.product.findFirst({
      where: { shopId: BigInt(SHOP_ID), itemStatus: "NORMAL" },
      include: { models: true }
    });
    assert(product, "Seeded product exists for test shop");

    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = nowSec - 60;
    const endSec = nowSec + 30 * 24 * 3600;

    // 1. Create private single-use loyalty voucher via official v2.voucher.add_voucher
    const addRes = await request(makeSignedUrl("/api/v2/voucher/add_voucher"), {
      method: "POST",
      body: {
        voucher_name: `SmartOmni Gold #req-${suffix}`,
        voucher_code: code,
        start_time: startSec,
        end_time: endSec,
        voucher_type: 1,
        reward_type: 2,
        usage_quantity: 1,
        min_basket_price: 200000,
        percentage: 20,
        max_price: 50000,
        display_channel_list: []
      }
    });
    assert(addRes.error === "", "v2.voucher.add_voucher creates private 1-use loyalty voucher");
    assert(addRes.response?.voucher_id > 0, "v2.voucher.add_voucher returns positive voucher_id");
    createdVoucherIds.push(BigInt(addRes.response.voucher_id));

    // 2. Duplicate code returns official duplicate error and is discoverable via get_voucher_list
    const dupRes = await request(makeSignedUrl("/api/v2/voucher/add_voucher"), {
      method: "POST",
      body: {
        voucher_name: `SmartOmni Gold #req-${suffix}`,
        voucher_code: code,
        start_time: startSec,
        end_time: endSec,
        voucher_type: 1,
        reward_type: 2,
        usage_quantity: 1,
        min_basket_price: 200000,
        percentage: 20,
        display_channel_list: []
      }
    });
    assert(dupRes.error === "voucher.voucher_code_duplicate_error", "Duplicate loyalty code returns voucher.voucher_code_duplicate_error");

    const listRes = await request(makeSignedUrl("/api/v2/voucher/get_voucher_list", { status: "all", page_no: 1, page_size: 100 }));
    assert(listRes.error === "", "v2.voucher.get_voucher_list succeeds");
    assert(
      listRes.response?.voucher_list?.some((v: any) => v.voucher_code === code),
      "Created loyalty voucher appears in get_voucher_list"
    );

    // 3. Private loyalty voucher is hidden from public shop detail, but visible in Seller Center list
    const shopDetail = await request(`/api/v2/simulator/shop/detail?shop_id=${SHOP_ID}`);
    assert(shopDetail.error === "", "Public shop detail succeeds");
    assert(
      !(shopDetail.response?.shop?.vouchers || []).some((v: any) => v.code === code),
      "Private loyalty voucher (display_channel_list=[]) is hidden from public shop detail"
    );

    const sellerList = await request(`/api/v2/simulator/voucher/list?shop_id=${SHOP_ID}&search_type=code&keyword=${code}`);
    assert(sellerList.error === "", "Seller Center voucher list succeeds");
    const sellerVoucher = (sellerList.response?.vouchers || []).find((v: any) => v.voucher_code === code);
    assert(sellerVoucher && sellerVoucher.usecase === 5, "Seller Center lists private loyalty voucher as usecase=5 (private)");

    // 4. Validate enforces min_basket_price and caps percentage discount by max_price (case-insensitive)
    const belowMin = await request("/api/v2/simulator/voucher/validate", {
      method: "POST",
      body: { voucher_code: code.toLowerCase(), shop_id: SHOP_ID, basket_amount: 150000 }
    });
    assert(belowMin.error === "error_business", "Validate rejects basket below min_basket_price");

    const validRes = await request("/api/v2/simulator/voucher/validate", {
      method: "POST",
      body: { voucher_code: code.toLowerCase(), shop_id: SHOP_ID, basket_amount: 400000 }
    });
    assert(validRes.error === "" && validRes.response?.valid === true, "Validate accepts lowercase code above min_basket_price");
    assert(validRes.response.discount_amount === 50000, "Validate caps 20% of 400,000 VND (80,000) to max_price 50,000 VND");
    assert(validRes.response.percentage === 20 && validRes.response.reward_type === 2, "Validate returns percentage & reward_type metadata");

    // 4b. Uncapped voucher with max_price=0 must NOT cap discount to 0
    const uncappedAdd = await request(makeSignedUrl("/api/v2/voucher/add_voucher"), {
      method: "POST",
      body: {
        voucher_name: `SmartOmni Uncapped #req-${suffix}`,
        voucher_code: uncappedCode,
        start_time: startSec,
        end_time: endSec,
        voucher_type: 1,
        reward_type: 2,
        usage_quantity: 1,
        min_basket_price: 0,
        percentage: 10,
        max_price: 0,
        display_channel_list: []
      }
    });
    assert(uncappedAdd.error === "", "Uncapped voucher with max_price=0 created");
    createdVoucherIds.push(BigInt(uncappedAdd.response.voucher_id));

    const uncappedVal = await request("/api/v2/simulator/voucher/validate", {
      method: "POST",
      body: { voucher_code: uncappedCode, shop_id: SHOP_ID, basket_amount: 300000 }
    });
    assert(uncappedVal.error === "" && uncappedVal.response?.discount_amount === 30000, "max_price=0 is treated as uncapped (10% of 300,000 = 30,000)");

    // 5. Checkout applies percentage voucher and increments currentUsage to 1/1
    const unitPrice = Number(product!.models[0]?.originalPrice ?? product!.originalPrice ?? 100000);
    const qty = Math.max(1, Math.ceil(300000 / Math.max(1, unitPrice)));
    const orderRes = await request("/api/v2/simulator/order/batch_checkout", {
      method: "POST",
      body: {
        buyer_user_id: 1001,
        buyer_username: "loyalty_tester",
        orders: [
          {
            shop_id: SHOP_ID,
            voucher_code: code.toLowerCase(),
            items: [
              {
                item_id: Number(product!.itemId),
                model_id: product!.models[0] ? Number(product!.models[0].modelId) : undefined,
                quantity: qty,
                item_price: unitPrice
              }
            ]
          }
        ]
      }
    });
    assert(orderRes.error === "" && orderRes.response?.orders?.length === 1, "Checkout with loyalty voucher succeeds");
    createdOrderSn = orderRes.response.orders[0].order_sn;

    const afterDetail = await request(makeSignedUrl("/api/v2/voucher/get_voucher", { voucher_id: Number(createdVoucherIds[0]) }));
    assert(afterDetail.response?.current_usage === 1, "Voucher current_usage incremented to 1 after checkout");

    // 6. Re-validating exhausted 1-use voucher is rejected
    const reusedRes = await request("/api/v2/simulator/voucher/validate", {
      method: "POST",
      body: { voucher_code: code, shop_id: SHOP_ID, basket_amount: 400000 }
    });
    assert(reusedRes.error === "error_business", "Exhausted 1-use voucher is rejected by /simulator/voucher/validate");

    console.log("\n✅ PHASE 24 LOYALTY VOUCHERS: ALL ASSERTIONS PASSED!");
  } finally {
    if (createdOrderSn) {
      await prisma.order.delete({ where: { orderSn: createdOrderSn } }).catch(() => {});
    }
    for (const vid of createdVoucherIds) {
      await prisma.voucher.delete({ where: { voucherId: vid } }).catch(() => {});
    }
    await prisma.$disconnect();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
