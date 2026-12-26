// Bookkeeping: receipts, sales, payouts, refunds, reconciliation and the production scheduler.
import {
  test,
  assert,
  jose,
  pdfLib,
  loader,
  harness,
  testShopConnections,
  productionSaleHarness,
  domesticMarkets,
  refundMoney,
  shopifyRefund,
} from './platform-harness.mjs';
import zlib from 'node:zlib';

test('Flatpay payout reports are listed and generated from the same checked Flatpay source as bookkeeping', async () => {
  const h = harness();
  try {
    const payment = {
      paymentID: '12345',
      merchantID: 'm',
      agreementNumber: '11',
      paidDate: '2026-09-03T00:00:00',
      currency: 'DKK',
      payoutAmount: 98,
      settlements: '56789',
    };
    const settlement = {
      settlementNumber: '56789',
      merchantID: 'm',
      agreementNumber: '11',
      currency: 'DKK',
      transactions: '1',
      grossPurchase: 100,
      grossSettlement: 100,
      netPurchase: 100,
      netSettlement: 98,
      payout: 98,
      feeAmount: 2,
      deduction: 2,
      refundAmount: 0,
      chargeback: 0,
      rollingReserve: 0,
      rollingRelease: 0,
      addedSum: 0,
      deductedSum: 0,
    };
    const tx = {
      transactionID: '9',
      settlementNumber: '56789',
      merchantID: 'm',
      agreementID: 'a',
      purchaseDate: '2026-09-02',
      transactionCode: 'Purchase',
      currency: 'DKK',
      grossAmount: 100,
      fees: 2,
      netAmount: 98,
    };
    h.sql
      .prepare(
        "INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES('company-a','shop-a1','flatpay','f','{\"merchantID\":\"m\",\"agreementNumber\":\"11\",\"agreementId\":\"a\"}','x','2026-09-01')",
      )
      .run();
    const record = h.sql.prepare(
      "INSERT INTO payment_records(company_id,webshop_id,provider,kind,external_id,occurred_at,payload_json,paid) VALUES('company-a','shop-a1','flatpay','payments',?,?,?,?)",
    );
    record.run('12345', '2026-09-03', JSON.stringify(payment), 1);
    record.run(
      '99999',
      '2026-10-01',
      JSON.stringify({ ...payment, paymentID: '99999', paidDate: null }),
      0,
    );
    const objects = new Map(),
      env = {
        ...h.env,
        PLATFORM_DOCUMENTS: {
          put: async (k, b) => objects.set(k, b),
          get: async (k) => (objects.has(k) ? { body: objects.get(k) } : null),
        },
      };
    const reads = [];
    const { handleDocuments } = loader({
      jose,
      'pdf-lib': pdfLib,
      './connections': {
        unseal: async () => ({ username: 'u', password: 'p' }),
      },
      './flatpay-read': {
        flatpayRead: async (c, resource, q) => {
          reads.push([resource, q.SettlementNumber]);
          return resource === 'payments'
            ? [payment]
            : resource === 'settlements'
              ? [settlement]
              : [tx];
        },
      },
    })('platform/documents.ts');
    const post = (externalId) =>
      handleDocuments(
        new Request('https://portal.test/x', {
          method: 'POST',
          headers: {
            origin: 'https://portal.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ externalId }),
        }),
        env,
        {
          id: 'local-a',
          email: 'a@example.test',
          platformAdmin: false,
          fullName: 'A',
        },
        'company-a',
        'shop-a1',
      );
    const list = async () =>
      (
        await (
          await h.request('/api/platform/tier1/shops/shop-a1/documents', {
            user: 'local-a',
          })
        ).json()
      ).documents.filter((d) => d.provider === 'flatpay');
    assert.deepEqual(
      (await list()).map((d) => [d.externalId, d.amount.amount, d.ready]),
      [['flatpay:12345', '98', false]],
    );
    await assert.rejects(() => post('flatpay:99999'), /Kun gennemførte/);
    await assert.rejects(() => post('flatpay:abc'), /Vælg en udbetaling/);
    const r = await post('flatpay:12345');
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual(
      reads.map((x) => x.join(':')),
      ['payments:56789', 'settlements:56789', 'transactions:56789'],
    );
    assert.ok(
      (
        await pdfLib.PDFDocument.load([...objects.values()][0])
      ).getPageCount() >= 1,
    );
    assert.deepEqual(
      (await list()).map((d) => d.ready),
      [true],
    );
    assert.equal((await (await post('flatpay:12345')).json()).existing, true);
    settlement.merchantID = 'other';
    h.sql.prepare('DELETE FROM platform_payout_documents').run();
    await assert.rejects(() => post('flatpay:12345'), /afstemmes entydigt/);
  } finally {
    h.close();
  }
});

test('payout documents reconcile transactions, scope PDFs and preserve generation claims', async () => {
  const payoutId = 'gid://shopify/ShopifyPaymentsPayout/77';
  const { payoutSummaryFields } = loader()('platform/payout-calculations.ts');
  const summary = Object.fromEntries(
    payoutSummaryFields.map((f) => [
      f,
      { amount: '0.00', currencyCode: 'DKK' },
    ]),
  );
  summary.chargesGross.amount = '100.00';
  summary.chargesFee.amount = '2.00';
  const source = {
    id: payoutId,
    issuedAt: '2026-09-01T12:00:00Z',
    status: 'PAID',
    transactionType: 'DEPOSIT',
    net: { amount: '98.00', currencyCode: 'DKK' },
    summary,
  };
  let mismatch = false,
    failStore = false;
  const h = harness(jose, async (url, opt) => {
    assert.equal(opt.redirect, 'manual');
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    if (url.includes('/balance/transactions.json'))
      return Response.json({
        transactions: [
          {
            id: 1,
            type: 'charge',
            test: false,
            payout_id: 77,
            currency: 'DKK',
            amount: '100.00',
            fee: '2.00',
            net: mismatch ? '97.00' : '98.00',
            source_type: 'charge',
            source_order_id: 42,
            processed_at: '2026-09-01T08:00:00Z',
          },
        ],
      });
    assert.doesNotMatch(JSON.parse(opt.body).query, /mutation/);
    return Response.json({
      data: { nodes: [{ id: 'gid://shopify/Order/42', name: '#42' }] },
    });
  });
  const objects = new Map(),
    env = {
      ...h.env,
      PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32),
      PLATFORM_DOCUMENTS: {
        put: async (k, b) => {
          if (failStore) throw Error('failed');
          objects.set(k, b);
        },
        get: async (k) => (objects.has(k) ? { body: objects.get(k) } : null),
      },
    };
  try {
    const { seal } = loader()('platform/connections.ts');
    for (const shop of ['shop-a1', 'shop-a2']) {
      const domain = shop + '.myshopify.com';
      h.sql
        .prepare(
          'INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted) VALUES(?,?,?,?,?)',
        )
        .run(
          'company-a',
          shop,
          'shopify',
          domain,
          await seal(env, ['company-a', shop, 'shopify', domain], {
            clientId: 'test',
            clientSecret: 'secret',
          }),
        );
      h.sql
        .prepare(
          'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
        )
        .run(
          'company-a',
          shop,
          'payouts',
          payoutId,
          source.issuedAt,
          JSON.stringify(source),
        );
    }
    const base = (shop) =>
      '/api/platform/companies/company-a/webshops/' + shop + '/documents';
    mismatch = true;
    assert.equal(
      (
        await h.request(base('shop-a1'), {
          env,
          user: 'local-a',
          method: 'POST',
          body: { externalId: payoutId },
        })
      ).status,
      409,
    );
    assert.equal(objects.size, 0);
    mismatch = false;
    const generated = await h.request(base('shop-a1'), {
      env,
      user: 'local-a',
      method: 'POST',
      body: { externalId: payoutId },
    });
    assert.equal(generated.status, 200, await generated.clone().text());
    const { id } = await generated.json();
    assert.equal(
      (await pdfLib.PDFDocument.load([...objects.values()][0])).getPageCount(),
      2,
    );
    assert.ok(
      [...objects.keys()][0].startsWith(
        'companies/company-a/webshops/shop-a1/',
      ),
    );
    assert.equal(
      (await h.request(base('shop-a1') + '?id=' + id, { env, user: 'local-b' }))
        .status,
      403,
    );
    assert.equal(
      (await h.request(base('shop-a2') + '?id=' + id, { env, user: 'local-a' }))
        .status,
      404,
    );
    assert.equal(
      (
        await h.request(base('shop-a1') + '?id=' + id, {
          env,
          user: 'local-reader',
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await (
          await h.request(base('shop-a1'), {
            env,
            user: 'local-a',
            method: 'POST',
            body: { externalId: payoutId },
          })
        ).json()
      ).existing,
      true,
    );
    failStore = true;
    assert.equal(
      (
        await h.request(base('shop-a2'), {
          env,
          user: 'local-a',
          method: 'POST',
          body: { externalId: payoutId },
        })
      ).status,
      500,
    );
    assert.equal(
      (
        await h.request(base('shop-a2'), {
          env,
          user: 'local-a',
          method: 'POST',
          body: { externalId: payoutId },
        })
      ).status,
      409,
    );
  } finally {
    h.close();
  }
});

test('refund and payout overviews page by the requested size up to 100', async () => {
  const h = harness(),
    base = '/api/platform/tier1/shops/shop-a1';
  try {
    const put = h.sql.prepare(
      "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','payouts',?,?,?)",
    );
    for (let i = 0; i < 30; i++) {
      const id = 'gid://shopify/ShopifyPaymentsPayout/' + (i + 1),
        at = new Date(Date.UTC(2026, 8, 1, 12, i)).toISOString();
      put.run(
        id,
        at,
        JSON.stringify({
          id,
          issuedAt: at,
          status: 'PAID',
          net: { amount: '10.00', currencyCode: 'DKK' },
        }),
      );
    }
    const page = async (q) =>
      (
        await h.request(base + '/payouts/overview' + q, { user: 'local-a' })
      ).json();
    let d = await page('?limit=25');
    assert.equal(d.total, 30);
    assert.equal(d.payouts.length, 25);
    d = await page('?limit=25&offset=25');
    assert.equal(d.payouts.length, 5);
    assert.equal((await page('')).payouts.length, 30);
    for (const q of ['?limit=101', '?limit=-1'])
      assert.equal(
        (await h.request(base + '/payouts/overview' + q, { user: 'local-a' }))
          .status,
        400,
      );
    assert.equal(
      (
        await h.request(base + '/refunds/overview?limit=25', {
          user: 'local-a',
        })
      ).status,
      200,
    );
  } finally {
    h.close();
  }
});

test('booking boundaries use Danish event dates and receipts override changed dates', () => {
  const { onboardingStatus: status } = loader({ jose })(
    'platform/booking-onboarding.ts',
  );
  assert.equal(
    status('2026-03-28T22:59:59Z', '2026-03-29', '2026-03-29'),
    'historical',
  );
  assert.equal(
    status('2026-03-28T23:00:00Z', '2026-03-29', '2026-03-29'),
    'reconciliation_required',
  );
  assert.equal(
    status('2026-03-29T22:00:00Z', '2026-03-30', '2026-03-30'),
    'reconciliation_required',
  );
  assert.equal(status('2026-03-30', '2026-03-29', '2026-04-01'), 'historical');
  assert.equal(status('2026-03-30', '', '2026-04-01'), 'setup_required');
  assert.equal(
    status(
      '2020-01-01',
      '',
      '',
      { voucher_status: 'Booked', source_json: 'same' },
      'same',
    ),
    'booked',
  );
  assert.equal(
    status(
      '2020-01-01',
      '',
      '',
      { voucher_status: 'Booked', source_json: 'same' },
      'changed',
    ),
    'booked_changed',
  );
  assert.equal(
    status(
      '2020-01-01',
      '',
      '',
      { voucher_status: 'Draft', source_json: 'same' },
      'same',
    ),
    'draft',
  );
  // A later sync that only adds or moves Shopify's updatedAt is not a changed post.
  const booked = JSON.stringify({
    id: 'gid://shopify/Order/1',
    name: '#1',
    currentTotalPriceSet: {
      shopMoney: { amount: '100.00', currencyCode: 'DKK' },
    },
  });
  const resynced = JSON.stringify({
    ...JSON.parse(booked),
    updatedAt: '2026-09-29T10:00:00Z',
  });
  assert.equal(
    status(
      '2020-01-01',
      '',
      '',
      { voucher_status: 'Booked', source_json: booked },
      resynced,
    ),
    'booked',
  );
  assert.equal(
    status(
      '2020-01-01',
      '',
      '',
      { voucher_status: 'Booked', source_json: booked },
      JSON.stringify({ ...JSON.parse(resynced), name: '#2' }),
    ),
    'booked_changed',
  );
});

test('production receipts serialize contenders, isolate tenants and never reopen uncertain or completed writes', async () => {
  const h = harness();
  try {
    const { saveReceipt, readReceipt } = loader()(
      'platform/production-receipts.ts',
    );
    const key = {
      company: 'company-a',
      shop: 'shop-a1',
      provider: 'shopify',
      module: 'orders',
      externalId: 'overlap',
      destination: '123',
    };
    const first = await saveReceipt(h.env, key, null, 'prepared', {
      amount: 100,
    });
    const races = await Promise.allSettled([
      saveReceipt(h.env, key, first, 'creating', { amount: 100 }),
      saveReceipt(h.env, key, first, 'creating', { amount: 100 }),
    ]);
    assert.equal(races.filter((r) => r.status === 'fulfilled').length, 1);
    const current = await readReceipt(h.env, key);
    const uncertain = await saveReceipt(
      h.env,
      key,
      current,
      'uncertain',
      current.payload,
    );
    await assert.rejects(
      () => saveReceipt(h.env, key, uncertain, 'creating', {}),
      /genstartes/,
    );
    await assert.rejects(
      () => saveReceipt(h.env, key, null, 'prepared', {}),
      /allerede/,
    );
    const other = await saveReceipt(
      h.env,
      { ...key, shop: 'shop-a2' },
      null,
      'prepared',
      { amount: 200 },
    );
    assert.equal(other.payload.amount, 200);
    assert.equal((await readReceipt(h.env, key)).payload.amount, 100);
    const booked = await saveReceipt(h.env, key, uncertain, 'booked', {
      guid: 'verified',
    });
    await assert.rejects(
      () => saveReceipt(h.env, key, booked, 'prepared', {}),
      /genstartes/,
    );
  } finally {
    h.close();
  }
});

test('production sale books once, reuses verified receipt and rejects stale, test and historical attempts', async () => {
  const h = await productionSaleHarness();
  try {
    await assert.rejects(
      () => h.call('inspect', null, { PLATFORM_ENV: 'remote-test' }),
      /ikke aktiveret/,
    );
    const inspected = await (await h.call('inspect')).json();
    assert.equal(inspected.phase, 'prepared');
    assert.equal(h.posts, 0);
    await assert.rejects(() => h.call('retry', 'stale'), /godkend/);
    const results = await Promise.allSettled([
      h.call('retry', inspected.version),
      h.call('retry', inspected.version),
    ]);
    assert.ok(results.some((r) => r.status === 'fulfilled'));
    assert.equal(h.posts, 1);
    assert.equal(h.books, 1);
    assert.equal(h.receipt().phase, 'booked');
    h.changeOrder();
    assert.equal((await (await h.call('inspect')).json()).phase, 'booked');
    assert.equal(h.posts, 1);
  } finally {
    h.close();
  }
  const changed = await productionSaleHarness();
  try {
    const inspected = await (await changed.call('inspect')).json();
    changed.changeOrder();
    await assert.rejects(
      () => changed.call('retry', inspected.version),
      /faktura-PDF/,
    );
    assert.equal(changed.posts, 0);
  } finally {
    changed.close();
  }
  const historical = await productionSaleHarness();
  try {
    historical.sql
      .prepare("UPDATE booking_start_dates SET start_date='2026-09-10'")
      .run();
    await assert.rejects(() => historical.call('inspect'), /bogføringsperiode/);
    assert.equal(historical.posts, 0);
  } finally {
    historical.close();
  }
});

test('production sale never recreates uncertain create and recovers known booked GUID by reading', async () => {
  const lost = await productionSaleHarness();
  try {
    const inspected = await (await lost.call('inspect')).json();
    lost.failCreate();
    await assert.rejects(
      () => lost.call('retry', inspected.version),
      /uafklaret/,
    );
    assert.equal(lost.receipt().phase, 'uncertain');
    await assert.rejects(() => lost.call('inspect'), /uafklaret/);
    assert.equal(lost.posts, 1);
    assert.equal(lost.books, 0);
  } finally {
    lost.close();
  }
  const booked = await productionSaleHarness();
  try {
    const inspected = await (await booked.call('inspect')).json();
    booked.failBook();
    await assert.rejects(
      () => booked.call('retry', inspected.version),
      /uafklaret/,
    );
    assert.equal(booked.receipt().phase, 'uncertain');
    assert.equal((await (await booked.call('inspect')).json()).phase, 'booked');
    assert.equal(booked.posts, 1);
    assert.equal(booked.books, 1);
  } finally {
    booked.close();
  }
});

test('reconciliation and production claims cannot win for the same source, in either order', async () => {
  const h = harness();
  try {
    const { saveReceipt } = loader()('platform/production-receipts.ts');
    const key = {
      company: 'company-a',
      shop: 'shop-a1',
      provider: 'shopify',
      module: 'orders',
      externalId: '123',
      destination: '123',
    };
    const reconcile = (id) =>
      h.sql
        .prepare(
          "INSERT INTO accounting_reconciliations(company_id,webshop_id,provider,module,external_id,organization_id,voucher_guid,voucher_status,source_json,evidence_json,actor_id) VALUES(?,?,?,?,?,?,?,'Booked','{}','{}','local-a')",
        )
        .run(
          'company-a',
          'shop-a1',
          'shopify',
          'orders',
          id,
          '123',
          'guid-' + id,
        );
    const prepared = await saveReceipt(h.env, key, null, 'prepared', {});
    reconcile('123');
    await assert.rejects(
      () => saveReceipt(h.env, key, prepared, 'creating', {}),
      /afstemt/,
    );
    const other = { ...key, externalId: '456' },
      pending = await saveReceipt(h.env, other, null, 'prepared', {});
    await saveReceipt(h.env, other, pending, 'creating', {});
    assert.throws(() => reconcile('456'), /allerede/);
    assert.equal(
      h.sql.prepare('SELECT count(*) n FROM accounting_reconciliations').get()
        .n,
      1,
    );
  } finally {
    h.close();
  }
});

test('automatic sync picks up new and changed orders every run, walks payout history once, and needs only a Shopify connection', async () => {
  const h = harness();
  try {
    h.sql
      .prepare(
        "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES('company-a','shop-a1','shopify','a1.myshopify.com','x',CURRENT_TIMESTAMP)",
      )
      .run();
    // No tier1_preferences row: the shop must still be synced.
    const orders = new Map(
      [1, 2, 3, 4, 5].map((n) => [n, `2026-09-2${n}T10:00:00Z`]),
    );
    const calls = [];
    const payoutPages = {
      null: { hasNextPage: true, endCursor: 'p2' },
      p2: { hasNextPage: true, endCursor: 'p3' },
      p3: { hasNextPage: false, endCursor: null },
    };
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './documents': { generatePayoutReport: async () => ({}) },
      './operations': {
        handleOperations: async (req, env, actor, company, shop, module) => {
          const b = await req.json();
          calls.push([shop, module, b.after, b.since]);
          if (module !== 'orders')
            return Response.json(
              module === 'payouts'
                ? payoutPages[b.after]
                : { hasNextPage: false, endCursor: null },
            );
          const rows = [...orders]
              .filter(([, u]) => u >= b.since)
              .sort((x, y) => x[1].localeCompare(y[1])),
            start = b.after ? Number(b.after) : 0,
            page = rows.slice(start, start + 2);
          return Response.json({
            count: page.length,
            hasNextPage: start + 2 < rows.length,
            endCursor: start + 2 < rows.length ? String(start + 2) : null,
            maxUpdatedAt:
              page
                .map((r) => r[1])
                .sort()
                .at(-1) ?? null,
            ids: page.map((r) => r[0]),
          });
        },
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs,
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    const again = async () => {
      h.sql
        .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
        .run();
      h.sql
        .prepare("DELETE FROM production_jobs WHERE job='pace.payouts'")
        .run();
      calls.length = 0;
      await run(env);
    };
    const orderCalls = () => calls.filter((c) => c[1] === 'orders'),
      state = (job) =>
        JSON.parse(
          h.sql
            .prepare(
              "SELECT cursor_json FROM production_jobs WHERE webshop_id='shop-a1' AND job=?",
            )
            .get(job).cursor_json,
        );
    await run(env);
    assert.ok(
      calls.every((c) => c[0] === 'shop-a1'),
      'shops without a Shopify connection are not imported',
    );
    assert.deepEqual(
      orderCalls().map((c) => [c[2], c[3]]),
      [
        [null, '2000-01-01T00:00:00Z'],
        ['2', '2000-01-01T00:00:00Z'],
        ['4', '2000-01-01T00:00:00Z'],
      ],
    );
    assert.equal(state('import.orders').since, '2026-09-25T09:50:00.000Z');
    assert.equal(state('import.orders').after, null);
    assert.deepEqual(
      calls.filter((c) => c[1] === 'payouts').map((c) => c[2]),
      [null, 'p2'],
    );
    // A new order and a later change to an older order are both fetched on the next run.
    orders.set(6, '2026-09-26T08:00:00Z');
    orders.set(2, '2026-09-26T09:00:00Z');
    await again();
    assert.deepEqual(
      orderCalls().map((c) => c[3]),
      ['2026-09-25T09:50:00.000Z', '2026-09-25T09:50:00.000Z'],
    );
    assert.equal(state('import.orders').since, '2026-09-26T08:50:00.000Z');
    assert.deepEqual(
      calls.filter((c) => c[1] === 'payouts').map((c) => c[2]),
      [null, 'p3'],
    );
    assert.equal(state('import.payouts').done, true);
    await again();
    assert.deepEqual(
      calls.filter((c) => c[1] === 'payouts').map((c) => c[2]),
      [null],
      'after one full walk only the newest page is fetched',
    );
    // Shops synced by the earlier backwards walk resume 30 days back, not from scratch.
    const scope = state('import.orders').scope;
    h.sql
      .prepare(
        "UPDATE production_jobs SET cursor_json=? WHERE webshop_id='shop-a1' AND job='import.orders'",
      )
      .run(JSON.stringify({ scope, after: 'old-cursor' }));
    await again();
    const resumed = Date.parse(orderCalls()[0][3]);
    assert.ok(Math.abs(resumed - (Date.now() - 30 * 86400000)) < 60000);
    assert.equal(orderCalls()[0][2], null);
  } finally {
    h.close();
  }
});
test('production scheduler is off in DEV, leases each shop and continues other orders after failure', async () => {
  const h = harness();
  try {
    const automation = {
      sales: true,
      payments: false,
      refunds: false,
      payouts: false,
      inventory: false,
      invoiceEmails: false,
      salesBookDinero: true,
    };
    for (const [company, shop] of [
      ['company-a', 'shop-a1'],
      ['company-b', 'shop-b1'],
    ]) {
      h.sql
        .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
        .run(
          company,
          shop,
          JSON.stringify({ automation, syncIntervalMinutes: 5 }),
          'r1',
        );
      for (const provider of ['shopify', 'dinero'])
        h.sql
          .prepare(
            'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
          )
          .run(company, shop, provider, '2026-09-01');
      for (const id of ['1', '2', '3'])
        h.sql
          .prepare(
            'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
          )
          .run(
            company,
            shop,
            'orders',
            'gid://shopify/Order/' + id,
            '2026-09-02T10:00:00Z',
            JSON.stringify({
              displayFulfillmentStatus: 'FULFILLED',
              fulfillments: [
                { createdAt: '2026-09-02T10:00:00Z', status: 'SUCCESS' },
              ],
            }),
          );
      for (const [id, payload] of [
        [
          'old',
          {
            displayFulfillmentStatus: 'FULFILLED',
            fulfillments: [
              { createdAt: '2026-08-01T10:00:00Z', status: 'SUCCESS' },
            ],
          },
        ],
        ['open', { displayFulfillmentStatus: 'UNFULFILLED', fulfillments: [] }],
        [
          'test',
          {
            test: true,
            displayFulfillmentStatus: 'FULFILLED',
            fulfillments: [
              { createdAt: '2026-09-02T10:00:00Z', status: 'SUCCESS' },
            ],
          },
        ],
      ])
        h.sql
          .prepare(
            'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
          )
          .run(
            company,
            shop,
            'orders',
            id,
            '2026-09-02T10:00:00Z',
            JSON.stringify(payload),
          );
    }
    for (const [company, shop] of [
      ['company-a', 'shop-a1'],
      ['company-b', 'shop-b1'],
    ])
      h.sql
        .prepare(
          "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES(?,?,'shopify',?,'x',CURRENT_TIMESTAMP)",
        )
        .run(company, shop, shop + '.myshopify.com');
    const calls = [],
      imports = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': domesticMarkets(h),
      './operations': {
        handleOperations: async (req, env, actor, company, shop, module) => {
          const b = await req.json();
          if (module === 'orders')
            imports.push([company, shop, module, b.since]);
          return Response.json({ hasNextPage: false, endCursor: null });
        },
      },
      './invoices': {
        handleInvoices: async (req, env, actor, company, action) => {
          const b = await req.json();
          if (b.externalId.endsWith('/1'))
            throw new Error('synthetic source failure');
          return Response.json({ invoice: { date: '2026-09-02T10:00:00Z' } });
        },
      },
      './production-sales': {
        handleProductionSale: async (req, env, actor, company, shop) => {
          calls.push([company, shop, actor.id, (await req.json()).externalId]);
          return Response.json({ phase: 'booked' });
        },
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs;
    assert.equal((await run(h.env)).status, 'disabled');
    assert.equal(imports.length, 0);
    const env = {
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    await Promise.all([run(env), run(env)]);
    assert.equal(imports.length, 2);
    assert.equal(calls.length, 4);
    // A 5-minute interval is planned from the start of the run with a minute of slack, so every 5-minute tick runs it.
    for (const row of h.sql
      .prepare(
        "SELECT webshop_id,next_run_at FROM production_jobs WHERE job='runtime'",
      )
      .all()) {
      const left = row.next_run_at - Date.now();
      assert.ok(
        ['shop-a1', 'shop-b1'].includes(row.webshop_id)
          ? left >= 3 * 60000 && left <= 4 * 60000
          : left >= 13 * 60000,
        row.webshop_id + ': ' + left,
      );
    }
    const { normalizeSyncInterval } = loader()(
      'platform/tier1/src/lib/sync-schedule.ts',
    );
    for (const value of [undefined, 1, 10])
      assert.equal(normalizeSyncInterval(value), 15);
    assert.equal(normalizeSyncInterval(5), 5);
    assert.equal(normalizeSyncInterval(30), 30);
    assert.deepEqual(calls.map((x) => [x[0], x[2]]).sort(), [
      ['company-a', 'local-a'],
      ['company-a', 'local-a'],
      ['company-b', 'local-b'],
      ['company-b', 'local-b'],
    ]);
    assert.equal(
      h.sql
        .prepare('SELECT count(*) n FROM production_attempts WHERE failures=1')
        .get().n,
      2,
    );
    assert.equal(
      h.sql
        .prepare("SELECT count(*) n FROM operation_runs WHERE status='failed'")
        .get().n,
      2,
    );
    await run(env);
    assert.equal(imports.length, 2);
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    await run(env);
    assert.equal(imports.length, 4);
    assert.equal(imports[0][3], '2000-01-01T00:00:00Z');
    assert.equal(calls.length, 4);
    h.sql
      .prepare(
        "INSERT INTO public_signups(company_id,user_id,cvr,terms_version,accepted_at,trial_ends_at,template_version) VALUES('company-a','local-a','12345678','test',0,1,1)",
      )
      .run();
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    await run(env);
    assert.equal(imports.length, 5);
    assert.equal(imports[4][0], 'company-b');
    await assert.rejects(
      () =>
        load('platform/auth.ts').requireCompany(
          h.env.PLATFORM_DB,
          { id: 'local-a', platformAdmin: false },
          'company-a',
        ),
      /Prøveperioden/,
    );
  } finally {
    h.close();
  }
});

test('with a queue the scheduler sends each due webshop once and each message runs only its own webshop', async () => {
  const h = harness();
  try {
    for (const [company, shop] of [
      ['company-a', 'shop-a1'],
      ['company-b', 'shop-b1'],
    ])
      h.sql
        .prepare(
          "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES(?,?,'shopify',?,'x',CURRENT_TIMESTAMP)",
        )
        .run(company, shop, shop + '.myshopify.com');
    const imports = [];
    const jobs = loader({
      jose,
      'pdf-lib': pdfLib,
      './documents': { generatePayoutReport: async () => ({}) },
      './operations': {
        handleOperations: async (req, env, actor, company, shop, module) => {
          if (module === 'orders') imports.push([company, shop, actor.id]);
          return Response.json({ hasNextPage: false, endCursor: null });
        },
      },
    })('platform/production-jobs.ts');
    const sent = [],
      queue = { sendBatch: async (messages) => sent.push(...messages) };
    assert.equal((await jobs.queueDueShops(h.env, queue)).status, 'disabled');
    assert.equal(sent.length, 0);
    const env = {
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    const result = await jobs.queueDueShops(env, queue);
    assert.equal(result.queued, sent.length);
    const bodies = sent.map((m) => m.body);
    for (const shop of ['shop-a1', 'shop-b1'])
      assert.equal(bodies.filter((b) => b.webshop === shop).length, 1, shop);
    assert.ok(bodies.every((b) => b.kind === 'shop'));
    const a1 = bodies.find((b) => b.webshop === 'shop-a1');
    assert.equal(a1.company, 'company-a');
    // The same message delivered twice at once: the lease lets one run.
    const runs = await Promise.all([
      jobs.runQueuedShop(env, a1),
      jobs.runQueuedShop(env, a1),
    ]);
    assert.equal(runs.filter(Boolean).length, 1);
    assert.deepEqual(imports, [['company-a', 'shop-a1', 'local-a']]);
    // A message naming a webshop of another company does nothing.
    assert.equal(
      await jobs.runQueuedShop(env, {
        kind: 'shop',
        company: 'company-b',
        webshop: 'shop-a1',
      }),
      false,
    );
    // The worker acknowledges every message, also an invalid one, so the queue never retries a run by itself.
    const acked = [];
    await h.worker.queue(
      {
        messages: [
          { body: a1, ack: () => acked.push('shop') },
          { body: 'ugyldig', ack: () => acked.push('invalid') },
        ],
      },
      h.env,
    );
    assert.equal(acked.length, 2);
    assert.ok(acked.includes('shop') && acked.includes('invalid'));
    // The next tick only sends webshops that are due again.
    sent.length = 0;
    await jobs.queueDueShops(env, queue);
    assert.equal(sent.filter((m) => m.body.webshop === 'shop-a1').length, 0);
    assert.equal(sent.filter((m) => m.body.webshop === 'shop-b1').length, 1);
  } finally {
    h.close();
  }
});
test('the job creates payout reports for paid Shopify Payments and Flatpay payouts, newest first, with a cooldown on failure', async () => {
  const h = harness();
  try {
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        'shop-a1',
        JSON.stringify({ automation: {}, syncIntervalMinutes: 15 }),
        'r1',
      );
    const payout = (n, status, day) =>
      h.sql
        .prepare(
          'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
        )
        .run(
          'company-a',
          'shop-a1',
          'payouts',
          'gid://shopify/ShopifyPaymentsPayout/' + n,
          `2026-09-${day}T10:00:00Z`,
          JSON.stringify({ status, transactionType: 'DEPOSIT' }),
        );
    for (let n = 1; n <= 5; n++) payout(n, 'PAID', 10 + n);
    payout(6, 'SCHEDULED', 20);
    h.sql
      .prepare(
        "INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES('company-a','shop-a1','flatpay','f','{}','x','2026-09-01')",
      )
      .run();
    const fp = h.sql.prepare(
      "INSERT INTO payment_records(company_id,webshop_id,provider,kind,external_id,occurred_at,payload_json,paid) VALUES('company-a','shop-a1','flatpay','payments',?,?,'{}',?)",
    );
    fp.run('700', '2026-09-19', 1);
    fp.run('701', '2026-09-25', 0);
    h.sql
      .prepare(
        "INSERT INTO platform_payout_documents(company_id,webshop_id,external_id,id,status,r2_key,source_json) VALUES('company-a','shop-a1','gid://shopify/ShopifyPaymentsPayout/1','d1','generated','k','{}')",
      )
      .run();
    let failing = '';
    const made = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './operations': {
        handleOperations: async () =>
          Response.json({ hasNextPage: false, endCursor: null }),
      },
      './documents': {
        generatePayoutReport: async (env, company, shop, id) => {
          if (id === failing) throw new Error('boom');
          made.push(id);
          h.sql
            .prepare(
              "INSERT INTO platform_payout_documents(company_id,webshop_id,external_id,id,status,r2_key,source_json) VALUES(?,?,?,?,'generated','k','{}')",
            )
            .run(company, shop, id, crypto.randomUUID());
          return { id: 'x' };
        },
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs,
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    failing = 'gid://shopify/ShopifyPaymentsPayout/4';
    await run(env);
    assert.deepEqual(made, [
      'flatpay:700',
      'gid://shopify/ShopifyPaymentsPayout/5',
      'gid://shopify/ShopifyPaymentsPayout/3',
      'gid://shopify/ShopifyPaymentsPayout/2',
    ]);
    assert.match(
      h.sql
        .prepare(
          "SELECT message FROM operation_runs WHERE module='auto.reports' AND status='failed'",
        )
        .get().message,
      /^En udbetalingsrapport kunne ikke dannes automatisk\. Udbetaling 4 \(Shopify Payments\): /,
    );
    // The list marks the payout whose automatic report failed, so it can be found and retried.
    const listed = (
      await (
        await h.request('/api/platform/tier1/shops/shop-a1/documents', {
          user: 'local-a',
        })
      ).json()
    ).documents;
    assert.equal(listed.find((d) => d.externalId.endsWith('/4')).failed, true);
    assert.equal(listed.find((d) => d.externalId.endsWith('/5')).failed, false);
    assert.equal(
      listed.find((d) => d.externalId.endsWith('/6')).status,
      'SCHEDULED',
    );
    // Upcoming Flatpay settlements are listed too, without a report until they are paid out.
    h.sql
      .prepare(
        "INSERT INTO payment_records(company_id,webshop_id,provider,kind,external_id,occurred_at,payload_json,paid) VALUES('company-a','shop-a1','flatpay','payments','upcoming:60622781','2026-09-30',?,0)",
      )
      .run(
        JSON.stringify({
          source: 'settlement',
          estimate: true,
          settlementNumber: 60622781,
          scheduledDate: '2026-09-30',
          paidDate: null,
          currency: 'DKK',
          payoutAmount: 1743.11,
        }),
      );
    const upcoming = (
      await (
        await h.request('/api/platform/tier1/shops/shop-a1/documents', {
          user: 'local-a',
        })
      ).json()
    ).documents.find((d) => d.externalId === 'flatpay:upcoming:60622781');
    assert.deepEqual(
      {
        status: upcoming.status,
        filename: upcoming.filename,
        date: upcoming.date,
        ready: upcoming.ready,
      },
      {
        status: 'SCHEDULED',
        filename: 'Afregning 60622781',
        date: '2026-09-30',
        ready: false,
      },
    );
    h.sql
      .prepare(
        "DELETE FROM payment_records WHERE external_id='upcoming:60622781'",
      )
      .run();
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    failing = '';
    await run(env);
    assert.equal(made.length, 4, 'the failed report waits for its cooldown');
    // A second failure of the same payout backs off further and does not ring the bell again.
    failing = 'gid://shopify/ShopifyPaymentsPayout/4';
    h.sql
      .prepare(
        "UPDATE production_attempts SET next_attempt_at=0 WHERE job='reports'",
      )
      .run();
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    await run(env);
    assert.equal(
      h.sql
        .prepare(
          "SELECT count(*) n FROM operation_runs WHERE module='auto.reports' AND status='failed'",
        )
        .get().n,
      1,
    );
    const retry = h.sql
      .prepare(
        "SELECT failures,next_attempt_at-attempted_at wait FROM production_attempts WHERE job='reports'",
      )
      .get();
    assert.equal(retry.failures, 2);
    assert.equal(retry.wait, 12 * 3600000);
    failing = '';
    h.sql
      .prepare(
        "UPDATE production_attempts SET next_attempt_at=0 WHERE job='reports'",
      )
      .run();
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    await run(env);
    assert.equal(made.at(-1), 'gid://shopify/ShopifyPaymentsPayout/4');
    assert.equal(made.length, 5);
  } finally {
    h.close();
  }
});

test('upcoming payouts are not booked early and show as awaiting payout instead of failed', async () => {
  const h = harness();
  try {
    const automation = {
      sales: false,
      payments: false,
      refunds: false,
      payouts: true,
      inventory: false,
      invoiceEmails: false,
      payoutsBookDinero: true,
    };
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        'shop-a1',
        JSON.stringify({ automation, syncIntervalMinutes: 15 }),
        'r1',
      );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const payout = (id, status) =>
      h.sql
        .prepare(
          'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
        )
        .run(
          'company-a',
          'shop-a1',
          'payouts',
          'gid://shopify/ShopifyPaymentsPayout/' + id,
          '2026-09-20T10:00:00Z',
          JSON.stringify({
            id: 'gid://shopify/ShopifyPaymentsPayout/' + id,
            issuedAt: '2026-09-20T10:00:00Z',
            status,
            net: { amount: '10.00', currencyCode: 'DKK' },
          }),
        );
    payout('1', 'PAID');
    payout('2', 'SCHEDULED');
    payout('3', 'IN_TRANSIT');
    const calls = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './operations': {
        handleOperations: async () =>
          Response.json({ hasNextPage: false, endCursor: null }),
      },
      './production-proposals': {
        handleProductionOther: async (req) => {
          const b = await req.json();
          calls.push([b.action, b.externalId]);
          return Response.json({
            phase: b.action === 'inspect' ? 'prepared' : 'booked',
            version: 'v',
          });
        },
      },
    });
    await load('platform/production-jobs.ts').runProductionJobs({
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    });
    assert.deepEqual(
      [...new Set(calls.map((c) => c[1]))],
      ['gid://shopify/ShopifyPaymentsPayout/1'],
    );
    assert.equal(
      h.sql
        .prepare("SELECT count(*) n FROM operation_runs WHERE status='failed'")
        .get().n,
      0,
    );
    for (const id of ['1', '2'])
      h.sql
        .prepare(
          "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a','shop-a1','payouts',?,0,0,1) ON CONFLICT(company_id,webshop_id,job,external_id) DO UPDATE SET failures=1",
        )
        .run('gid://shopify/ShopifyPaymentsPayout/' + id);
    const rows = (
      await (
        await h.request('/api/platform/tier1/shops/shop-a1/payouts/overview', {
          user: 'local-a',
        })
      ).json()
    ).payouts;
    const booking = Object.fromEntries(
      rows.map((r) => [r.id.split('/').pop(), [r.status, r.booking]]),
    );
    assert.deepEqual(booking, {
      1: ['Udbetalt', 'failed_retry'],
      2: ['Kommende', 'expected'],
      3: ['Under overførsel', 'expected'],
    });
  } finally {
    h.close();
  }
});

test('production proposals validate current Shopify payouts, numeric refund references and scoped Flatpay settlement', async () => {
  const h = harness();
  try {
    const a = {
      bank: '55000',
      clearing: '55110',
      fees: '7220',
      shopifyPaymentsClearing: '55100',
      flatpayClearing: '55105',
      refundGoodsVat: '2000',
      vatCode: 'U25',
      noVatCode: 'NONE',
    };
    const chart = [55000, 55110, 7220, 55100, 55105, 2000].map((n) => ({
      number: String(n),
      name: String(n),
      hidden: false,
      vatCode: n === 2000 ? 'U25' : '',
      kind: 'entry',
    }));
    for (const provider of ['shopify', 'flatpay', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    h.sql
      .prepare(
        'INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        'company-a',
        'shop-a1',
        'flatpay',
        'identity',
        JSON.stringify({
          merchantID: 'm',
          agreementId: 'a',
          agreementNumber: '11',
        }),
        'encrypted',
        '2026-09-01',
      );
    const { payoutSummaryFields } = loader()('platform/payout-calculations.ts');
    const summary = Object.fromEntries(
      payoutSummaryFields.map((f) => [
        f,
        { amount: '0.00', currencyCode: 'DKK' },
      ]),
    );
    summary.chargesGross.amount = '100.00';
    summary.chargesFee.amount = '2.00';
    const payout = {
      id: 'gid://shopify/ShopifyPaymentsPayout/1',
      issuedAt: '2026-09-02T12:00:00Z',
      status: 'PAID',
      transactionType: 'DEPOSIT',
      net: { amount: '98.00', currencyCode: 'DKK' },
      summary,
    };
    const refund = {
      id: 'gid://shopify/ShopifyPaymentsBalanceTransaction/2',
      type: 'REFUND',
      test: false,
      transactionDate: '2026-09-02T12:00:00Z',
      amount: { amount: '-100.00', currencyCode: 'DKK' },
      associatedOrder: { id: 'gid://shopify/Order/4', name: '#4' },
      sourceOrderTransactionId: '99999999999999999',
    };
    const money = (v) => ({ shopMoney: { amount: v, currencyCode: 'DKK' } }),
      connection = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
    const details = {
      id: 'refund',
      processedAt: '2026-09-02T12:00:00Z',
      refundLineItems: connection([
        { subtotalSet: money('80.00'), totalTaxSet: money('20.00') },
      ]),
      refundShippingLines: connection([]),
      orderAdjustments: connection([]),
      transactions: connection([
        {
          id:
            'gid://shopify/OrderTransaction/' + refund.sourceOrderTransactionId,
          kind: 'REFUND',
          status: 'SUCCESS',
          test: false,
          amountSet: money('100.00'),
        },
      ]),
    };
    const payment = {
      paymentID: '12345',
      merchantID: 'm',
      agreementNumber: '11',
      paidDate: '2026-09-02T12:00:00Z',
      currency: 'DKK',
      payoutAmount: 98,
      settlements: '56789',
    };
    const settlement = {
      settlementNumber: '56789',
      merchantID: 'm',
      agreementNumber: '11',
      currency: 'DKK',
      transactions: '1',
      grossPurchase: 100,
      grossSettlement: 100,
      netPurchase: 100,
      netSettlement: 98,
      payout: 98,
      feeAmount: 2,
      deduction: 2,
      refundAmount: 0,
      chargeback: 0,
      rollingReserve: 0,
      rollingRelease: 0,
      addedSum: 0,
      deductedSum: 0,
      balanceTransfer: 0,
      reversals: 0,
    };
    const objects = new Map(),
      env = {
        ...h.env,
        PLATFORM_DOCUMENTS: {
          put: async (key, bytes) => objects.set(key, bytes),
          get: async (key) =>
            objects.has(key)
              ? {
                  size: 8,
                  etag: key,
                  arrayBuffer: async () => objects.get(key).buffer,
                }
              : null,
        },
      };
    const ctx = {
      env,
      company: 'company-a',
      shop: 'shop-a1',
      credentials: { organizationId: '123' },
      mapping: { accounts_json: JSON.stringify(a) },
      prefs: {
        preferences_json: JSON.stringify({
          automation: {
            payoutsBookDinero: true,
            refundsBookDinero: true,
            attachments: true,
          },
        }),
      },
      sourceRow: { payload_json: JSON.stringify(payment) },
    };
    let calls = 0;
    const api = loader({
      jose,
      'pdf-lib': pdfLib,
      './production-booking': {
        handleProductionBooking: async (
          req,
          e,
          actor,
          company,
          shop,
          kind,
          module,
          provider,
          pattern,
          prepare,
        ) => {
          const b = await req.json();
          assert.match(b.externalId, pattern);
          return prepare({ ...ctx, id: b.externalId });
        },
      },
      './dinero-read': { readDineroAccounts: async () => chart },
      './invoice-source': {
        shopAccess: async () => ({ shop: 'a.myshopify.com' }),
        orderQuery: async (access, query) => {
          calls++;
          return query.includes('Payout')
            ? { node: payout }
            : query.includes('RefundDetails')
              ? { order: { refunds: [details] } }
              : { node: refund };
        },
      },
      './payout-source': {
        fetchPayoutTransactionsWithSources: async () => ({
          transactions: [],
          sources: new Map(),
        }),
      },
      './payout-pdf': { buildPayoutReport: async () => new Uint8Array(8) },
      './connections': {
        unseal: async () => ({ username: 'synthetic', password: 'synthetic' }),
      },
      './flatpay-read': {
        flatpayRead: async (c, resource) =>
          resource === 'payments'
            ? [payment]
            : resource === 'settlements'
              ? [settlement]
              : [
                  {
                    transactionID: '9',
                    settlementNumber: '56789',
                    merchantID: 'm',
                    agreementID: 'a',
                    purchaseDate: '2026-09-02',
                    transactionCode: 'Purchase',
                    currency: 'DKK',
                    grossAmount: 100,
                    fees: 2,
                    netAmount: 98,
                  },
                ],
      },
    })('platform/production-proposals.ts');
    const run = (kind, externalId) =>
      api.handleProductionOther(
        new Request('https://portal.example.test', {
          method: 'POST',
          body: JSON.stringify({ externalId }),
        }),
        env,
        {},
        'company-a',
        'shop-a1',
        kind,
      );
    const p = await run('payout', payout.id);
    assert.deepEqual(
      p.snapshot.voucher.Lines.map((x) => x.Amount),
      [100, 2, 98],
    );
    assert.ok(p.file);
    assert.match(p.snapshot.pdfKey, /companies\/company-a\/webshops\/shop-a1/);
    const r = await run('refund', refund.id);
    assert.deepEqual(
      r.snapshot.expected.map((x) => x.gross),
      [-10000, 10000],
    );
    assert.match(r.snapshot.voucher.ExternalReference, /^wtb:shop-a1:refund:/);
    const f = await run('flatpay', '12345');
    assert.deepEqual(
      f.snapshot.voucher.Lines.map((x) => x.Amount),
      [100, 2, 98],
    );
    assert.ok(f.file);
    // Bookkeeping registers its report on Udbetalingsrapporter and reuses it next time: one report per payout.
    const doc = (id) =>
      h.sql
        .prepare(
          'SELECT r2_key FROM platform_payout_documents WHERE external_id=?',
        )
        .get(id)?.r2_key;
    assert.equal(doc(payout.id), p.snapshot.pdfKey);
    assert.equal(doc('flatpay:12345'), f.snapshot.pdfKey);
    h.sql
      .prepare(
        "UPDATE platform_payout_documents SET r2_key='companies/company-a/webshops/shop-a1/payout-reports/shown.pdf' WHERE external_id=?",
      )
      .run(payout.id);
    objects.set(
      'companies/company-a/webshops/shop-a1/payout-reports/shown.pdf',
      new Uint8Array(8),
    );
    assert.equal(
      (await run('payout', payout.id)).snapshot.pdfKey,
      'companies/company-a/webshops/shop-a1/payout-reports/shown.pdf',
    );
    ctx.prefs.preferences_json = JSON.stringify({
      automation: { payoutsBookDinero: true, attachments: false },
    });
    assert.equal((await run('flatpay', '12345')).file, undefined);
    assert.equal((await run('payout', payout.id)).file, undefined);
    settlement.chargeback = 1;
    await assert.rejects(() => run('flatpay', '12345'));
    refund.sourceOrderTransactionId = 'another';
    await assert.rejects(() => run('refund', refund.id));
    payout.summary.chargesGross.amount = '101.00';
    await assert.rejects(() => run('payout', payout.id));
    assert.ok(calls >= 5);
  } finally {
    h.close();
  }
});

test('production sale respects disabled attachments while preserving its PDF and booking receipt', async () => {
  for (const attach of [false, true]) {
    const h = await productionSaleHarness();
    try {
      h.sql
        .prepare(
          "UPDATE tier1_preferences SET preferences_json=json_set(preferences_json,'$.automation.attachments',json(?))",
        )
        .run(attach ? 'true' : 'false');
      const inspected = await (await h.call('inspect')).json();
      await h.call('retry', inspected.version);
      assert.equal(h.uploads, attach ? 1 : 0);
      assert.equal(h.posts, 1);
      assert.equal(h.books, 1);
      assert.equal(h.receipt().phase, 'booked');
      assert.ok(JSON.parse(h.receipt().payload_json).pdfKey);
    } finally {
      h.close();
    }
  }
});

test('a sale the voucher check rejects shows and logs the reason, not an unexpected error', async () => {
  const h = await productionSaleHarness();
  try {
    // No such account in the chart: the sales draft is not ready, and voucherFor rejects it.
    h.sql
      .prepare(
        "UPDATE accounting_mapping SET accounts_json=json_set(accounts_json,'$.clearing','99999') WHERE company_id='company-a'",
      )
      .run();
    await assert.rejects(
      () => h.call('inspect'),
      (error) =>
        error.status === 409 && /mellemregningskonto/.test(error.message),
    );
    const logged = h.sql
      .prepare(
        "SELECT details_json FROM record_events WHERE event='error' AND module='orders'",
      )
      .all()
      .map((row) => JSON.parse(row.details_json));
    assert.equal(logged.length, 1);
    assert.equal(logged[0].stage, 'Bogføring: sale');
    assert.match(logged[0].message, /mellemregningskonto/);
    assert.equal(h.posts, 0);
  } finally {
    h.close();
  }
});

test("a sale is booked on the webshop's own mellemregningskonto", async () => {
  const h = await productionSaleHarness();
  try {
    // The company's account is not in the chart; only the webshop's own account can make the booking pass.
    h.sql
      .prepare(
        "UPDATE accounting_mapping SET accounts_json=json_set(accounts_json,'$.clearing','99999') WHERE company_id='company-a'",
      )
      .run();
    h.sql
      .prepare(
        "UPDATE tier1_preferences SET preferences_json=json_set(preferences_json,'$.accounts',json('{\"clearing\":\"55000\"}')) WHERE webshop_id='shop-a1'",
      )
      .run();
    const inspected = await (await h.call('inspect')).json();
    await h.call('retry', inspected.version);
    assert.equal(h.receipt().phase, 'booked');
    const voucher = JSON.parse(h.receipt().payload_json).voucher;
    assert.ok(
      voucher.Lines.every(
        (line) =>
          String(line.AccountNumber) !== '99999' &&
          String(line.BalancingAccountNumber) !== '99999',
      ),
    );
    assert.match(JSON.stringify(voucher), /55000/);
  } finally {
    h.close();
  }
});

test('booking display distinguishes waiting, safe retries and uncertain writes without crossing shops', async () => {
  const h = harness();
  try {
    const load = loader({ jose }),
      get = () =>
        load('platform/booking-onboarding.ts').bookingStatuses(
          h.env,
          'company-a',
          'shop-a1',
        );
    const source = JSON.stringify({ displayFulfillmentStatus: 'UNFULFILLED' });
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        'shop-a1',
        JSON.stringify({ automation: { sales: true } }),
        'r1',
      );
    let status = await get();
    assert.equal(
      status('shopify', 'orders', 'same', '2026-09-01', source),
      'pending',
    );
    h.sql
      .prepare('INSERT INTO production_attempts VALUES(?,?,?,?,?,?,?)')
      .run('company-b', 'shop-b1', 'sales', 'same', 1, 2, 1);
    status = await get();
    assert.equal(
      status('shopify', 'orders', 'same', '2026-09-01', source),
      'pending',
    );
    h.sql
      .prepare('INSERT INTO production_attempts VALUES(?,?,?,?,?,?,?)')
      .run('company-a', 'shop-a1', 'sales', 'same', 1, 2, 1);
    status = await get();
    assert.equal(
      status('shopify', 'orders', 'same', '2026-09-01', source),
      'failed_retry',
    );
    h.sql
      .prepare(
        'INSERT INTO accounting_connections(company_id,organization_id,credentials_encrypted,revision,chart_json) VALUES(?,?,?,?,?)',
      )
      .run('company-a', '123', 'unused', 'r1', '[]');
    h.sql
      .prepare(
        'INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(
        'company-a',
        'shop-a1',
        'shopify',
        'orders',
        'same',
        '123',
        'uncertain',
        'v1',
        JSON.stringify({ sourceJson: source }),
      );
    status = await get();
    assert.equal(
      status('shopify', 'orders', 'same', '2026-09-01', source),
      'failed_manual',
    );
    h.sql.exec("UPDATE production_receipts SET phase='booked'");
    status = await get();
    assert.equal(
      status('shopify', 'orders', 'same', '2026-09-01', source),
      'booked',
    );
    const labels = load(
      'platform/tier1/src/lib/payout-status.ts',
    ).payoutStatusLabel;
    assert.equal(labels('PAID'), labels('Udbetalt'));
    assert.equal(labels('Afregnet'), labels('PAID'));
    assert.equal(labels('SCHEDULED'), labels('Kommende'));
    assert.equal(labels('FAILED'), 'Fejlet');
  } finally {
    h.close();
  }
});

test('"Synkronisér nu" invoices and books fulfilled orders at once, only as the automation switches allow', async () => {
  const h = harness();
  try {
    const prefs = (automation) =>
      h.sql
        .prepare(
          'INSERT INTO tier1_preferences VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET preferences_json=excluded.preferences_json',
        )
        .run(
          'company-a',
          'shop-a1',
          JSON.stringify({ automation, syncIntervalMinutes: 15 }),
          'r1',
        );
    prefs({ sales: true, salesBookDinero: true, invoiceEmails: false });
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const order = (id, payload) =>
      h.sql
        .prepare(
          'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
        )
        .run(
          'company-a',
          'shop-a1',
          'orders',
          'gid://shopify/Order/' + id,
          '2026-09-02T10:00:00Z',
          JSON.stringify(payload),
        );
    order('1', {
      displayFulfillmentStatus: 'FULFILLED',
      fulfillments: [{ createdAt: '2026-09-02T10:00:00Z', status: 'SUCCESS' }],
    });
    order('2', {
      displayFulfillmentStatus: 'FULFILLED',
      fulfillments: [{ createdAt: '2026-09-02T10:00:00Z', status: 'SUCCESS' }],
    });
    order('3', { displayFulfillmentStatus: 'UNFULFILLED', fulfillments: [] });
    h.sql.exec(
      "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) SELECT company_id,webshop_id,external_id,'DK','DKK' FROM operation_snapshots WHERE module='orders'",
    );
    const imports = [],
      sales = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': domesticMarkets(h),
      './operations': {
        handleOperations: async () => {
          imports.push(1);
          return Response.json({ hasNextPage: false, endCursor: null });
        },
      },
      './invoices': {
        handleInvoices: async (req, env, actor, company, action) => {
          const b = await req.json();
          if (action === 'generate')
            h.sql
              .prepare(
                "INSERT OR IGNORE INTO platform_invoices VALUES(?,?,?,?,?,'generated',?,?,?,CURRENT_TIMESTAMP)",
              )
              .run(
                'company-a',
                'shop-a1',
                b.externalId,
                'doc-' + b.externalId,
                'f',
                'k',
                '{}',
                '{}',
              );
          return Response.json({ invoice: { date: '2026-09-02T10:00:00Z' } });
        },
      },
      './production-sales': {
        handleProductionSale: async (req) => {
          const b = await req.json();
          if (b.action === 'inspect')
            return Response.json({
              phase:
                h.sql
                  .prepare(
                    'SELECT phase FROM production_receipts WHERE external_id=?',
                  )
                  .get(b.externalId)?.phase || 'prepared',
              version: 'v',
            });
          sales.push(b.externalId);
          h.sql
            .prepare(
              "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders',?,'dinero','booked','v','{}')",
            )
            .run(b.externalId);
          return Response.json({ phase: 'booked' });
        },
      },
    });
    const { runSalesNow } = load('platform/production-jobs.ts'),
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    assert.deepEqual(await runSalesNow(h.env, 'company-a', 'shop-a1'), {
      status: 'disabled',
    });
    h.sql
      .prepare(
        "INSERT INTO production_jobs(company_id,webshop_id,job,next_run_at) VALUES('company-a','shop-a1','runtime',?)",
      )
      .run(Date.now() + 600000);
    assert.deepEqual(await runSalesNow(env, 'company-a', 'shop-a1'), {
      status: 'completed',
      invoices: 2,
      booked: 2,
      drafts: 0,
      sent: 0,
      failed: 0,
    });
    assert.deepEqual(sales.sort(), [
      'gid://shopify/Order/1',
      'gid://shopify/Order/2',
    ]);
    assert.equal(
      imports.length,
      0,
      'only the sales steps run; the orders were just fetched by the page',
    );
    const job = h.sql
      .prepare(
        "SELECT lease_owner,next_run_at FROM production_jobs WHERE job='runtime'",
      )
      .get();
    assert.equal(job.lease_owner, null);
    assert.ok(
      job.next_run_at > Date.now() + 500000,
      'the schedule is left as it was',
    );
    assert.deepEqual(await runSalesNow(env, 'company-a', 'shop-a1'), {
      status: 'completed',
      invoices: 0,
      booked: 0,
      drafts: 0,
      sent: 0,
      failed: 0,
    });
    h.sql
      .prepare(
        "UPDATE production_jobs SET lease_owner='cron',lease_until=? WHERE job='runtime'",
      )
      .run(Date.now() + 60000);
    assert.deepEqual(await runSalesNow(env, 'company-a', 'shop-a1'), {
      status: 'busy',
    });
    prefs({ sales: false, invoiceEmails: false });
    assert.deepEqual(await runSalesNow(env, 'company-a', 'shop-a1'), {
      status: 'off',
    });
    const { processedSummary } = loader()(
      'platform/tier1/src/lib/order-processing.ts',
    );
    assert.equal(
      processedSummary({
        status: 'completed',
        invoices: 1,
        sent: 0,
        booked: 2,
        drafts: 0,
        failed: 1,
      }),
      '1 faktura dannet · 2 ordrer bogført i Dinero · 1 ordre kunne ikke behandles – se klokken',
    );
    assert.equal(
      processedSummary({
        status: 'completed',
        invoices: 0,
        sent: 0,
        booked: 0,
        drafts: 0,
        failed: 0,
      }),
      'Ingen nye afsendte ordrer at fakturere eller bogføre',
    );
    // Through the portal: company administrators only, and nothing is written outside production.
    const path = '/api/platform/tier1/shops/shop-a1/shopify/orders/process';
    assert.equal(
      (
        await h.request(path, {
          user: 'local-reader',
          method: 'POST',
          body: {},
        })
      ).status,
      403,
    );
    const response = await h.request(path, {
      user: 'local-a',
      method: 'POST',
      body: {},
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).status, 'disabled');
  } finally {
    h.close();
  }
});

test('ViaBill is read at most every 30 minutes and backs off quietly when it answers 429', async () => {
  const h = harness();
  try {
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        'shop-a1',
        JSON.stringify({ automation: {}, syncIntervalMinutes: 5 }),
        'r1',
      );
    h.sql
      .prepare(
        "INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES('company-a','shop-a1','viabill','v','{}','x','2026-09-01')",
      )
      .run();
    let answer = 'ok';
    const calls = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './payments': {
        handlePayments: async (req, env, actor, company, shop, provider) => {
          const b = await req.json();
          calls.push(provider + '.' + b.kind);
          if (answer === '429')
            return Response.json(
              {
                error:
                  'ViaBill begrænser hentningen (HTTP 429). Vent lidt og prøv igen.',
              },
              { status: 422 },
            );
          if (answer === '401')
            return Response.json(
              {
                error:
                  'ViaBill kunne ikke godkende API key og secret (HTTP 401) ved hentning af afregningsdata.',
              },
              { status: 422 },
            );
          return Response.json({ count: 0, next: null });
        },
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs,
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    const again = async () => {
      h.sql
        .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
        .run();
      h.sql
        .prepare("DELETE FROM production_jobs WHERE job='pace.payouts'")
        .run();
      await run(env);
    };
    const pace = () =>
      JSON.parse(
        h.sql
          .prepare(
            "SELECT cursor_json FROM production_jobs WHERE webshop_id='shop-a1' AND job='viabill.pace'",
          )
          .get().cursor_json,
      );
    const failures = () =>
      h.sql
        .prepare(
          "SELECT count(*) n FROM operation_runs WHERE module LIKE 'auto.import.viabill%' AND status='failed'",
        )
        .get().n;
    answer = '429';
    await run(env);
    assert.deepEqual(
      calls,
      ['viabill.payment'],
      'a 429 stops the rest of this ViaBill run',
    );
    assert.equal(failures(), 0, 'throttling does not ring the bell');
    assert.equal(pace().wait, 3600000);
    assert.ok(Math.abs(pace().nextAt - (Date.now() + 3600000)) < 60000);
    await again();
    assert.equal(
      calls.length,
      1,
      'it waits an hour even with a 5-minute interval',
    );
    h.sql
      .prepare(
        "UPDATE production_jobs SET cursor_json=? WHERE job='viabill.pace'",
      )
      .run(JSON.stringify({ ...pace(), nextAt: 0 }));
    await again();
    assert.equal(
      pace().wait,
      7200000,
      'the wait doubles while ViaBill keeps refusing',
    );
    answer = 'ok';
    h.sql
      .prepare(
        "UPDATE production_jobs SET cursor_json=? WHERE job='viabill.pace'",
      )
      .run(JSON.stringify({ ...pace(), nextAt: 0 }));
    calls.length = 0;
    await again();
    assert.deepEqual(calls, ['viabill.payment', 'viabill.payout']);
    assert.equal(pace().wait, 0);
    assert.ok(Math.abs(pace().nextAt - (Date.now() + 30 * 60000)) < 60000);
    await again();
    assert.equal(
      calls.length,
      2,
      'at most every 30 minutes after a successful read',
    );
    // Other ViaBill errors still ring the bell.
    answer = '401';
    h.sql
      .prepare(
        "UPDATE production_jobs SET cursor_json=? WHERE job='viabill.pace'",
      )
      .run(JSON.stringify({ nextAt: 0, wait: 0 }));
    await again();
    assert.ok(failures() >= 1);
  } finally {
    h.close();
  }
});

test('a payout that cannot be reconciled on its payout date waits as Afventer for 2 days before it counts as failed', async () => {
  const h = harness();
  try {
    const automation = { payouts: true, payoutsBookDinero: true };
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        'shop-a1',
        JSON.stringify({ automation, syncIntervalMinutes: 15 }),
        'r1',
      );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-01-01');
    const zero = { amount: '0.00', currencyCode: 'DKK' },
      payout = (n, issuedAt) =>
        h.sql
          .prepare(
            "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','payouts',?,?,?)",
          )
          .run(
            'gid://shopify/ShopifyPaymentsPayout/' + n,
            issuedAt,
            JSON.stringify({
              id: 'gid://shopify/ShopifyPaymentsPayout/' + n,
              issuedAt,
              status: 'PAID',
              transactionType: 'DEPOSIT',
              net: { amount: '100.00', currencyCode: 'DKK' },
              summary: {
                chargesGross: { amount: '100.00', currencyCode: 'DKK' },
                chargesFee: zero,
              },
            }),
          );
    const today = new Date().toISOString(),
      old = new Date(Date.now() - 3 * 86400000).toISOString();
    payout(1, today);
    payout(2, old);
    // Shopify has not linked the transactions yet: reports and bookings fail for every payout.
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './operations': {
        handleOperations: async () =>
          Response.json({ hasNextPage: false, endCursor: null }),
      },
      './documents': {
        generatePayoutReport: async () => {
          throw new Error(
            'Shopifys transaktioner stemmer ikke med nettoudbetalingen.',
          );
        },
      },
      './production-proposals': {
        handleProductionOther: async () =>
          Response.json(
            {
              error:
                'Shopifys transaktioner stemmer ikke med nettoudbetalingen.',
            },
            { status: 409 },
          ),
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs,
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    await run(env);
    const attempt = (job, n) =>
      h.sql
        .prepare(
          'SELECT failures,next_attempt_at-attempted_at wait FROM production_attempts WHERE job=? AND external_id=?',
        )
        .get(job, 'gid://shopify/ShopifyPaymentsPayout/' + n);
    assert.deepEqual(
      { ...attempt('payouts', 1) },
      { failures: 0, wait: 2 * 3600000 },
      'today: not ready, retried in 2 hours',
    );
    assert.deepEqual(
      { ...attempt('reports', 1) },
      { failures: 0, wait: 2 * 3600000 },
    );
    assert.equal(
      attempt('payouts', 2).failures,
      1,
      'after 2 days it is a real failure',
    );
    assert.equal(attempt('reports', 2).failures, 1);
    const bell = h.sql
      .prepare("SELECT message FROM operation_runs WHERE status='failed'")
      .all()
      .map((r) => r.message)
      .join(' ');
    assert.doesNotMatch(bell, /Udbetaling 1 /);
    assert.match(bell, /Udbetaling 2 /);
    const statuses = Object.fromEntries(
      (
        await (
          await h.request(
            '/api/platform/tier1/shops/shop-a1/payouts/overview',
            { user: 'local-a' },
          )
        ).json()
      ).payouts.map((p) => [p.id.split('/').pop(), p.booking]),
    );
    assert.equal(statuses['1'], 'reconciliation_required', 'shown as Afventer');
    assert.match(statuses['2'], /^failed/);
  } finally {
    h.close();
  }
});

test('orders and refunds follow the chosen interval; payouts run hourly (15 min when due) and inventory every 4 hours', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: { inventory: true },
        syncIntervalMinutes: 5,
      }),
      'r1',
    );
    h.sql
      .prepare(
        "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES('company-a','shop-a1','shopify','shop-a1.myshopify.com','x',CURRENT_TIMESTAMP)",
      )
      .run();
    h.sql
      .prepare(
        "INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES('company-a','shop-a1','flatpay','f','{}','x','2026-09-01')",
      )
      .run();
    const imports = [],
      providers = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './operations': {
        handleOperations: async (req, env, actor, company, shop, module) => {
          if (shop === 'shop-a1') imports.push(module);
          return Response.json({ hasNextPage: false, endCursor: null });
        },
      },
      './payments': {
        handlePayments: async (req, env, actor, company, shop, provider) => {
          if (shop === 'shop-a1')
            providers.push(provider + '.' + (await req.json()).kind);
          return Response.json({ count: 0, next: null });
        },
      },
    });
    const run = load('platform/production-jobs.ts').runProductionJobs,
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    const again = async () => {
      imports.length = 0;
      providers.length = 0;
      h.sql
        .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
        .run();
      await run(env);
    };
    const ago = (group, minutes) =>
      h.sql
        .prepare(
          "UPDATE production_jobs SET cursor_json=? WHERE webshop_id='shop-a1' AND job=?",
        )
        .run(
          JSON.stringify({ lastAt: Date.now() - minutes * 60000 }),
          'pace.' + group,
        );
    await run(env);
    assert.deepEqual(imports, [
      'orders',
      'refunds',
      'payments',
      'payouts',
      'inventory',
    ]);
    assert.ok(providers.length > 0);
    await again();
    assert.deepEqual(
      imports,
      ['orders', 'refunds'],
      'payouts and inventory wait',
    );
    assert.equal(providers.length, 0);
    ago('payouts', 61);
    await again();
    assert.deepEqual(imports, ['orders', 'refunds', 'payments', 'payouts']);
    assert.ok(providers.length > 0);
    // A payout due today is checked every 15 minutes.
    h.sql
      .prepare(
        "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','payouts','gid://shopify/ShopifyPaymentsPayout/9',?,?)",
      )
      .run(new Date().toISOString(), JSON.stringify({ status: 'IN_TRANSIT' }));
    ago('payouts', 16);
    await again();
    assert.ok(imports.includes('payouts'));
    ago('payouts', 10);
    await again();
    assert.ok(!imports.includes('payouts'));
    ago('inventory', 241);
    await again();
    assert.ok(imports.includes('inventory'));
  } finally {
    h.close();
  }
});

test('orders get their country and currency in a separate step, without changing the booked order data', async () => {
  const asked = [];
  const network = async (url, opt) => {
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    const { query, variables } = JSON.parse(opt.body);
    if (!query.includes('OrderMarkets')) throw Error('unexpected request');
    asked.push(...variables.ids);
    return Response.json({
      data: {
        nodes: variables.ids.map((id) =>
          id.endsWith('/3')
            ? null
            : {
                id,
                presentmentCurrencyCode: id.endsWith('/1') ? 'SEK' : 'DKK',
                shipping: id.endsWith('/1') ? { countryCodeV2: 'SE' } : null,
                billing: { countryCodeV2: 'DK' },
                total: {
                  presentmentMoney: {
                    amount: id.endsWith('/1') ? '1450.00' : '100.00',
                    currencyCode: id.endsWith('/1') ? 'SEK' : 'DKK',
                  },
                },
              },
        ),
      },
    });
  };
  const h = harness(jose, network),
    env = { PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32) };
  try {
    await testShopConnections(h, env);
    const order = (n) => {
      const payload = JSON.stringify({
        id: 'gid://shopify/Order/' + n,
        name: '#' + n,
        createdAt: '2026-09-2' + n + 'T10:00:00Z',
        displayFulfillmentStatus: 'FULFILLED',
        currentTotalPriceSet: {
          shopMoney: { amount: '1000.00', currencyCode: 'DKK' },
        },
        totalRefundedSet: {
          shopMoney: { amount: '0.00', currencyCode: 'DKK' },
        },
        paymentGatewayNames: ['shopify_payments'],
      });
      h.sql
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders',?,?,?)",
        )
        .run(
          'gid://shopify/Order/' + n,
          '2026-09-2' + n + 'T10:00:00Z',
          payload,
        );
      return payload;
    };
    const before = [order(1), order(2), order(3)];
    const { fillOrderMarkets, orderMarket } = loader({ jose, fetch: network })(
      'platform/order-markets.ts',
    );
    assert.deepEqual(
      orderMarket({
        id: 'x',
        presentmentCurrencyCode: 'SEK',
        shipping: { countryCodeV2: 'SE' },
        billing: { countryCodeV2: 'DK' },
      }),
      {
        country: 'SE',
        currency: 'SEK',
        total: null,
        orderTotal: null,
        netPayment: null,
      },
      'goods go to the shipping country',
    );
    const totals = (edited) =>
      orderMarket({
        id: 'x',
        edited,
        original: { shopMoney: { amount: '500.00' } },
        current: { shopMoney: { amount: '350.00' } },
      }).orderTotal;
    assert.equal(totals(false), '500.00', 'the total before refunds');
    assert.equal(
      totals(true),
      '350.00',
      'an edited order shows its total after the edit, as its invoice',
    );
    assert.deepEqual(
      orderMarket({
        id: 'x',
        shipping: null,
        billing: { countryCodeV2: 'NO' },
        presentmentCurrencyCode: 'nok!',
      }),
      {
        country: 'NO',
        currency: null,
        total: null,
        orderTotal: null,
        netPayment: null,
      },
    );
    assert.equal(
      await fillOrderMarkets({ ...h.env, ...env }, 'company-a', 'shop-a1'),
      3,
    );
    assert.equal(
      await fillOrderMarkets({ ...h.env, ...env }, 'company-a', 'shop-a1'),
      0,
      'orders are asked for once',
    );
    assert.equal(asked.length, 3);
    assert.deepEqual(
      h.sql
        .prepare(
          'SELECT external_id,country,currency,presentment_total FROM order_markets ORDER BY external_id',
        )
        .all()
        .map((r) => [
          r.external_id.slice(-1),
          r.country,
          r.currency,
          r.presentment_total,
        ]),
      [
        ['1', 'SE', 'SEK', '1450.00'],
        ['2', 'DK', 'DKK', '100.00'],
        ['3', null, null, null],
      ],
    );
    assert.deepEqual(
      h.sql
        .prepare(
          "SELECT payload_json FROM operation_snapshots WHERE module='orders' ORDER BY external_id",
        )
        .all()
        .map((r) => r.payload_json),
      before,
      'order snapshots are untouched',
    );
    assert.equal(
      h.sql
        .prepare(
          "SELECT count(*) n FROM record_events WHERE event='source_changed'",
        )
        .get().n,
      0,
    );
    const list = async (q) =>
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25' + q,
          { user: 'local-a' },
        )
      ).json();
    const all = await list('');
    assert.deepEqual(all.countries, ['DK', 'SE']);
    const swedish = all.orders.find((o) => o.country === 'SE');
    assert.match(swedish.customerTotal, /1\.450,00.*SEK/);
    assert.equal(
      all.orders.find((o) => o.country === 'DK').customerTotal,
      null,
    );
    assert.deepEqual(
      (await list('&country=SE')).orders.map((o) => o.id),
      ['#1'],
    );
    assert.equal((await list('&country=SE')).total, 1);
    assert.deepEqual(
      (await list('&country=unknown')).orders.map((o) => o.id),
      ['#3'],
    );
    assert.equal(
      (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?country=sverige',
          { user: 'local-a' },
        )
      ).status,
      400,
    );
  } finally {
    h.close();
  }
});

test('orders to another country or in another currency are held from invoicing and booking until markets are set up', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: {
          sales: true,
          salesBookDinero: true,
          invoiceEmails: true,
        },
        syncIntervalMinutes: 15,
      }),
      'r1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const order = (n, country, currency) => {
      h.sql
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders',?,?,?)",
        )
        .run(
          'gid://shopify/Order/' + n,
          '2026-09-02T10:00:00Z',
          JSON.stringify({
            id: 'gid://shopify/Order/' + n,
            name: '#' + n,
            createdAt: '2026-09-02T10:00:00Z',
            displayFulfillmentStatus: 'FULFILLED',
            fulfillments: [
              { createdAt: '2026-09-02T12:00:00Z', status: 'SUCCESS' },
            ],
            currentTotalPriceSet: {
              shopMoney: { amount: '100.00', currencyCode: 'DKK' },
            },
            totalRefundedSet: {
              shopMoney: { amount: '0.00', currencyCode: 'DKK' },
            },
            paymentGatewayNames: ['shopify_payments'],
          }),
        );
      h.sql
        .prepare(
          "INSERT INTO invoice_orders(company_id,webshop_id,external_id,name,created_at,payload_json) VALUES('company-a','shop-a1',?,?,'2026-09-02T10:00:00Z','{}')",
        )
        .run('gid://shopify/Order/' + n, '#' + n);
      if (country !== undefined)
        h.sql
          .prepare(
            "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1',?,?,?)",
          )
          .run('gid://shopify/Order/' + n, country, currency);
    };
    order(1, 'DK', 'DKK');
    order(2, 'SE', 'SEK');
    order(3, 'SE', 'DKK');
    order(4, 'DK', 'SEK');
    order(5);
    const touched = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': {
        ...loader()('platform/order-markets.ts'),
        fillOrderMarkets: async () => 0,
      },
      './invoices': {
        handleInvoices: async (req, env, actor, company, action) => {
          touched.push(
            'invoice:' + (await req.json()).externalId.split('/').pop(),
          );
          return Response.json({ invoice: { date: '2026-09-02T10:00:00Z' } });
        },
      },
      './production-sales': {
        handleProductionSale: async (req) => {
          const b = await req.json();
          touched.push('book:' + b.externalId.split('/').pop());
          return Response.json({ phase: 'booked' });
        },
      },
    });
    await load('platform/production-jobs.ts').runProductionJobs({
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    });
    assert.deepEqual(
      [...new Set(touched.map((t) => t.split(':')[1]))],
      ['1'],
      'only the domestic order; order 5 waits until its market is known',
    );
    // Manual actions are refused as well, with an explanation.
    const markets = loader()('platform/order-markets.ts');
    for (const n of [2, 3, 4])
      assert.equal(
        await markets.isForeignOrder(
          h.env.PLATFORM_DB,
          'company-a',
          'shop-a1',
          'gid://shopify/Order/' + n,
        ),
        true,
        String(n),
      );
    for (const n of [1, 5])
      assert.equal(
        await markets.isForeignOrder(
          h.env.PLATFORM_DB,
          'company-a',
          'shop-a1',
          'gid://shopify/Order/' + n,
        ),
        false,
        String(n),
      );
    const listed = (
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25',
          { user: 'local-a' },
        )
      ).json()
    ).orders;
    assert.equal(
      listed.find((o) => o.id === '#2').status,
      'Afventer · marked ikke sat op',
    );
    assert.notEqual(
      listed.find((o) => o.id === '#1').status,
      'Afventer · marked ikke sat op',
    );
    const invoice = await h.request(
      '/api/platform/tier1/shops/shop-a1/invoices',
      {
        user: 'local-a',
        method: 'POST',
        body: { action: 'generate', externalId: 'gid://shopify/Order/2' },
      },
    );
    assert.equal(invoice.status, 409);
    assert.match(
      (await invoice.json()).error,
      /ikke er sat op til fakturering og bogføring/,
    );
  } finally {
    h.close();
  }
});

test('a refunded order stays Bogført and shows its original amount and what was realized', async () => {
  const h = harness();
  try {
    const original = {
      id: 'gid://shopify/Order/2683',
      name: '#2683',
      createdAt: '2026-10-02T08:00:00Z',
      displayFinancialStatus: 'PAID',
      displayFulfillmentStatus: 'FULFILLED',
      fulfillments: [{ createdAt: '2026-10-02T09:00:00Z', status: 'SUCCESS' }],
      paymentGatewayNames: ['MobilePay'],
      currentTotalPriceSet: {
        shopMoney: { amount: '5.24', currencyCode: 'DKK' },
      },
      totalRefundedSet: { shopMoney: { amount: '0.00', currencyCode: 'DKK' } },
    };
    // After a partial refund with a returned item, Shopify lowers the current total and raises the refunded amount.
    const refunded = {
      ...original,
      displayFinancialStatus: 'PARTIALLY_REFUNDED',
      currentTotalPriceSet: {
        shopMoney: { amount: '1.95', currencyCode: 'DKK' },
      },
      totalRefundedSet: { shopMoney: { amount: '3.29', currencyCode: 'DKK' } },
    };
    h.sql
      .prepare(
        "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders',?,?,?)",
      )
      .run(original.id, original.createdAt, JSON.stringify(refunded));
    h.sql
      .prepare(
        "INSERT INTO accounting_connections(company_id,organization_id,credentials_encrypted,revision,chart_json) VALUES('company-a','123','x','r','[]')",
      )
      .run();
    h.sql
      .prepare(
        "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders',?,'123','booked','v',?)",
      )
      .run(
        original.id,
        JSON.stringify({ sourceJson: JSON.stringify(original) }),
      );
    h.sql
      .prepare(
        "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency,order_total,net_payment) VALUES('company-a','shop-a1',?,'DK','DKK','5.24','1.95')",
      )
      .run(original.id);
    const order = (
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25',
          { user: 'local-a' },
        )
      ).json()
    ).orders.find((o) => o.id === '#2683');
    assert.equal(
      order.status,
      'Bogført',
      'a refund is booked on its own and does not change the booked sale',
    );
    assert.match(order.amount, /5,24/);
    assert.match(order.realized, /1,95/);
    // A cancellation after booking still counts as a change.
    h.sql
      .prepare(
        'UPDATE operation_snapshots SET payload_json=? WHERE external_id=?',
      )
      .run(
        JSON.stringify({ ...refunded, cancelledAt: '2026-10-02T10:00:00Z' }),
        original.id,
      );
    const cancelled = (
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25',
          { user: 'local-a' },
        )
      ).json()
    ).orders.find((o) => o.id === '#2683');
    assert.equal(cancelled.status, 'Afstemt · ændret post');
    // Cancelled before its sale was booked: nothing is waiting.
    h.sql.exec('DELETE FROM production_receipts');
    const unbooked = (
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25',
          { user: 'local-a' },
        )
      ).json()
    ).orders.find((o) => o.id === '#2683');
    assert.equal(unbooked.status, 'Annulleret');
    // Also when the sale failed before it was cancelled (e.g. no VAT on the invoice).
    h.sql
      .prepare(
        "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a','shop-a1','sales',?,0,0,3)",
      )
      .run(original.id);
    const failedBefore = (
      await (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/shopify/orders?limit=25',
          { user: 'local-a' },
        )
      ).json()
    ).orders.find((o) => o.id === '#2683');
    assert.equal(failedBefore.status, 'Annulleret');
  } finally {
    h.close();
  }
});

test('a refund is read the same way for every gateway, partial or full, and must add up to the money returned', () => {
  const { normalizeRefund } = loader()('platform/order-refunds.ts');
  const order = {
    id: 'gid://shopify/Order/2683',
    name: '#2683',
    taxesIncluded: true,
    totalPriceSet: refundMoney('1000.00'),
  };
  const partial = normalizeRefund(order, shopifyRefund(), 1);
  assert.equal(partial.problem, null);
  assert.equal(partial.gross, 40000);
  assert.equal(partial.full, false);
  assert.deepEqual(partial.gateways, [
    { gateway: 'mobilepay', name: 'MobilePay', amount: 40000 },
  ]);
  assert.deepEqual(
    partial.lines.map((l) => [l.kind, l.net, l.tax]),
    [['goods', 32000, 8000]],
    'the subtotal includes VAT in a shop with prices incl. VAT',
  );
  // Shopify may also give the subtotal without VAT; the reading that adds up is used.
  assert.deepEqual(
    normalizeRefund(
      order,
      shopifyRefund({ lines: [['Ring', '320.00', '80.00']] }),
      1,
    ).lines.map((l) => [l.net, l.tax]),
    [[32000, 8000]],
  );
  // Shipping, and a full refund through Shopify Payments.
  const full = normalizeRefund(
    order,
    shopifyRefund({
      lines: [['Ring', '950.00', '190.00']],
      shipping: [['50.00', '10.00']],
      transactions: [
        ['1000.00', 'shopify_payments', 'Shopify Payments', 'SUCCESS'],
      ],
    }),
    2,
  );
  assert.equal(full.full, true);
  assert.deepEqual(
    full.lines.map((l) => [l.kind, l.net + l.tax]),
    [
      ['goods', 95000],
      ['shipping', 5000],
    ],
  );
  // Less returned than the items: Shopify's discrepancy becomes a (negative) regulation with VAT.
  const less = normalizeRefund(
    order,
    shopifyRefund({
      adjustments: [['REFUND_DISCREPANCY', '50.00', '10.00']],
      transactions: [['350.00', 'viabill', 'ViaBill', 'SUCCESS']],
    }),
    1,
  );
  assert.deepEqual(
    less.lines.map((l) => [l.kind, l.net, l.tax]),
    [
      ['goods', 32000, 8000],
      ['services', -4000, -1000],
    ],
  );
  // Lines that do not add up, without a regulation, are never booked.
  assert.match(
    normalizeRefund(
      order,
      shopifyRefund({
        transactions: [['390.00', 'mobilepay', 'MobilePay', 'SUCCESS']],
      }),
      1,
    ).problem,
    /stemmer ikke/,
  );
  // Nothing returned yet (pending), or only a restock: not a refund to book.
  assert.equal(
    normalizeRefund(
      order,
      shopifyRefund({
        transactions: [['400.00', 'mobilepay', 'MobilePay', 'PENDING']],
      }),
      1,
    ),
    null,
  );
  // The voucher credits the clearing account the sale debited.
  const { refundVoucher } = loader()('platform/refund-voucher.ts');
  const mapping = {
    clearing: '55110',
    vatCode: 'U25',
    noVatCode: 'none',
    refundGoodsVat: '1000',
    refundGoodsNoVat: '1050',
    refundShippingVat: '1350',
    refundShippingNoVat: '1300',
    refundServicesVat: '1400',
    refundServicesNoVat: '1450',
  };
  const voucher = refundVoucher(
    {
      transactionId: less.id,
      orderName: '#2683',
      date: '2026-09-20',
      gross: less.gross,
      parts: less.lines.map((l) => ({
        kind: l.kind,
        net: l.net,
        tax: l.tax,
        description: l.title,
      })),
    },
    mapping,
  ).voucher;
  assert.deepEqual(
    voucher.Lines.map((l) => [l.AccountNumber, l.Amount]),
    [
      [55110, -350],
      [1000, 400],
      [1400, -50],
    ],
  );
});

test('refunds of refunded orders are fetched once per change, listed across gateways and wait for the sale before booking', async () => {
  const asked = [];
  const network = async (url, opt) => {
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    const { query, variables } = JSON.parse(opt.body);
    if (!query.includes('ToolboxOrderRefunds'))
      throw Error('unexpected request');
    asked.push(variables.id);
    return Response.json({
      data: {
        order: {
          id: variables.id,
          name: '#2683',
          taxesIncluded: true,
          totalPriceSet: refundMoney('1000.00'),
          refunds: [
            shopifyRefund({
              id: 2,
              processedAt: '2026-09-22T10:00:00Z',
              lines: [['Kæde', '200.00', '40.00']],
              transactions: [['200.00', 'mobilepay', 'MobilePay', 'SUCCESS']],
            }),
            shopifyRefund(),
          ],
        },
      },
    });
  };
  const h = harness(jose, network),
    env = { PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32) };
  try {
    await testShopConnections(h, env);
    const order = (refunded) =>
      h.sql
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders','gid://shopify/Order/2683','2026-09-10T10:00:00Z',?) ON CONFLICT DO UPDATE SET payload_json=excluded.payload_json",
        )
        .run(
          JSON.stringify({
            id: 'gid://shopify/Order/2683',
            name: '#2683',
            paymentGatewayNames: ['mobilepay'],
            currentTotalPriceSet: refundMoney('400.00'),
            totalRefundedSet: refundMoney(refunded),
          }),
        );
    order('400.00');
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    h.sql
      .prepare(
        "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1','gid://shopify/Order/2683','DK','DKK')",
      )
      .run();
    const { syncOrderRefunds } = loader({ jose, fetch: network })(
      'platform/order-refunds.ts',
    );
    assert.deepEqual(
      await syncOrderRefunds({ ...h.env, ...env }, 'company-a', 'shop-a1'),
      { orders: 1, refunds: 2 },
    );
    assert.deepEqual(
      await syncOrderRefunds({ ...h.env, ...env }, 'company-a', 'shop-a1'),
      { orders: 0, refunds: 0 },
      'an unchanged order is not asked again',
    );
    order('600.00');
    assert.equal(
      (await syncOrderRefunds({ ...h.env, ...env }, 'company-a', 'shop-a1'))
        .orders,
      1,
      'a new refund on the order is read',
    );
    assert.equal(asked.length, 2);
    const rows = h.sql
      .prepare(
        "SELECT external_id,json_extract(payload_json,'$.sequence') sequence FROM order_refunds ORDER BY occurred_at",
      )
      .all()
      .map((r) => [r.external_id.split('/').pop(), r.sequence]);
    assert.deepEqual(
      rows,
      [
        ['1', 1],
        ['2', 2],
      ],
      'credit notes are numbered in refund order',
    );
    assert.equal(
      h.sql
        .prepare(
          "SELECT count(*) n FROM record_events WHERE module='order_refunds' AND event='imported'",
        )
        .get().n,
      2,
    );
    const list = await (
      await h.request(
        '/api/platform/tier1/shops/shop-a1/order-refunds?from=2026-09-01&to=2026-09-30',
        { user: 'local-a' },
      )
    ).json();
    assert.deepEqual(
      list.refunds.map((r) => [
        r.orderName,
        r.amount,
        r.gateways.join(),
        r.full,
        r.booking,
      ]),
      [
        ['#2683', 200, 'MobilePay', false, 'sale_pending'],
        ['#2683', 400, 'MobilePay', false, 'sale_pending'],
      ],
    );
    assert.deepEqual(list.totals, [{ currency: 'DKK', count: 2, amount: 600 }]);
    // An order cancelled and fully refunded before its sale was booked needs no bookkeeping: its refunds
    // show as closed and leave "Kræver handling", also when a try on them failed before.
    const attentionTitles = async () =>
      (
        await (
          await h.request('/api/platform/tier1/shops/shop-a1/attention', {
            user: 'local-a',
          })
        ).json()
      ).items.map((i) => i.title);
    h.sql
      .prepare(
        "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a','shop-a1','credit','gid://shopify/Refund/1',0,0,2),('company-a','shop-a1','sales','gid://shopify/Order/2683',0,0,2)",
      )
      .run();
    assert.equal((await attentionTitles()).length, 2);
    const setOrder = (patch) =>
      h.sql
        .prepare(
          "UPDATE operation_snapshots SET payload_json=json_patch(payload_json,?) WHERE external_id='gid://shopify/Order/2683'",
        )
        .run(JSON.stringify(patch));
    setOrder({ cancelledAt: '2026-09-12T10:00:00Z' });
    assert.equal(
      (await attentionTitles()).length,
      2,
      'cancelled but not fully refunded still needs handling',
    );
    setOrder({ displayFinancialStatus: 'REFUNDED' });
    assert.deepEqual(await attentionTitles(), []);
    const closed = await (
      await h.request(
        '/api/platform/tier1/shops/shop-a1/order-refunds?from=2026-09-01&to=2026-09-30',
        { user: 'local-a' },
      )
    ).json();
    assert.deepEqual(
      closed.refunds.map((r) => r.booking),
      ['void', 'void'],
    );
    const { voidOrderSql } = loader()('platform/order-refunds.ts');
    const voided = () =>
      h.sql
        .prepare(
          'SELECT count(*) n FROM order_refunds s WHERE ' +
            voidOrderSql('s', 's.order_id'),
        )
        .get().n;
    assert.equal(voided(), 2);
    h.sql.exec('DELETE FROM production_attempts');
    setOrder({ cancelledAt: null, displayFinancialStatus: null });
    assert.equal(voided(), 0);
    // Once the sale is in Dinero the refunds are ready to book.
    h.sql
      .prepare(
        "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders','gid://shopify/Order/2683','org','booked','v','{}')",
      )
      .run();
    const { saleBookedSql } = loader()('platform/order-refunds.ts');
    assert.equal(
      h.sql
        .prepare(
          'SELECT count(*) n FROM order_refunds s WHERE ' + saleBookedSql,
        )
        .get().n,
      2,
    );
    assert.equal(
      (
        await h.request(
          '/api/platform/tier1/shops/shop-a1/order-refunds/credit-note?externalId=gid://shopify/Refund/1',
          { user: 'local-a' },
        )
      ).status,
      404,
      'no credit note for an order not invoiced here',
    );
  } finally {
    h.close();
  }
});

test('the schedule books refunds of domestic orders whose sale is booked, never twice and never a foreign one', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: { refunds: true, refundsBookDinero: true },
        syncIntervalMinutes: 15,
      }),
      'r1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const refund = (n, country, sale, legacy) => {
      const id = 'gid://shopify/Refund/' + n,
        orderId = 'gid://shopify/Order/' + n;
      h.sql
        .prepare(
          "INSERT INTO order_refunds(company_id,webshop_id,external_id,order_id,occurred_at,payload_json) VALUES('company-a','shop-a1',?,?,'2026-09-20T10:00:00Z',?)",
        )
        .run(
          id,
          orderId,
          JSON.stringify({
            id,
            orderId,
            orderName: '#' + n,
            processedAt: '2026-09-20T10:00:00Z',
            currency: 'DKK',
            gross: 10000,
            problem: null,
            lines: [],
          }),
        );
      h.sql
        .prepare(
          "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1',?,?,'DKK')",
        )
        .run(orderId, country);
      if (sale)
        h.sql
          .prepare(
            "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders',?,'org','booked','v','{}')",
          )
          .run(orderId);
      if (legacy)
        h.sql
          .prepare(
            "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','refunds',?,'org','booked','v',?)",
          )
          .run(
            'gid://shopify/ShopifyPaymentsBalanceTransaction/' + n,
            JSON.stringify({ source: { refund: { id } } }),
          );
    };
    refund(1, 'DK', true, false);
    refund(2, 'DK', false, false);
    refund(3, 'SE', true, false);
    refund(4, 'DK', true, true);
    const booked = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': {
        ...loader()('platform/order-markets.ts'),
        fillOrderMarkets: async () => 0,
      },
      './order-refunds': {
        ...loader()('platform/order-refunds.ts'),
        syncOrderRefunds: async () => ({ orders: 0, refunds: 0 }),
      },
      './production-proposals': {
        handleProductionOther: async (req, env, actor, company, shop, kind) => {
          const b = await req.json();
          booked.push(
            kind + ':' + b.externalId.split('/').pop() + ':' + b.action,
          );
          return Response.json({
            phase: b.action === 'inspect' ? 'prepared' : 'booked',
            version: 'v',
          });
        },
      },
    });
    await load('platform/production-jobs.ts').runProductionJobs({
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    });
    assert.deepEqual(booked, [
      'order_refund:1:inspect',
      'order_refund:1:retry',
    ]);
  } finally {
    h.close();
  }
});

test('a post that keeps failing rings the bell once, with the post and the reason, and is retried with growing pauses', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: { sales: true, salesBookDinero: true },
        syncIntervalMinutes: 15,
      }),
      'r1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    h.sql
      .prepare(
        "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders','gid://shopify/Order/2701','2026-09-02T10:00:00Z',?)",
      )
      .run(
        JSON.stringify({
          id: 'gid://shopify/Order/2701',
          name: '#2701',
          test: false,
          cancelledAt: null,
          displayFulfillmentStatus: 'FULFILLED',
          fulfillments: [
            { createdAt: '2026-09-03T10:00:00Z', status: 'SUCCESS' },
          ],
          currentTotalPriceSet: {
            shopMoney: { amount: '100.00', currencyCode: 'DKK' },
          },
        }),
      );
    h.sql
      .prepare(
        "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1','gid://shopify/Order/2701','DK','DKK')",
      )
      .run();
    let load;
    load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': {
        ...loader()('platform/order-markets.ts'),
        fillOrderMarkets: async () => 0,
      },
      './order-refunds': {
        ...loader()('platform/order-refunds.ts'),
        syncOrderRefunds: async () => ({ orders: 0, refunds: 0 }),
      },
      './invoices': {
        handleInvoices: async () => {
          const { InvoiceCheckError } = load('platform/invoice-check.ts');
          throw new InvoiceCheckError(
            'Ordren er ændret eller refunderet. Faktura/kreditnota skal gennemgås særskilt.',
          );
        },
      },
    });
    const jobs = load('platform/production-jobs.ts'),
      env = {
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      };
    const due = () =>
      h.sql.exec(
        'UPDATE production_jobs SET next_run_at=0,lease_until=0;UPDATE production_attempts SET next_attempt_at=0',
      );
    await jobs.runProductionJobs(env);
    const failed = () =>
      h.sql
        .prepare(
          "SELECT message FROM operation_runs WHERE module='auto.sales' AND status='failed'",
        )
        .all()
        .map((r) => r.message);
    assert.deepEqual(failed(), [
      'Ordre #2701: Ordren er ændret eller refunderet. Faktura/kreditnota skal gennemgås særskilt.',
    ]);
    assert.match(
      h.sql
        .prepare("SELECT details_json FROM record_events WHERE event='error'")
        .get().details_json,
      /ændret eller refunderet/,
      'the order log keeps the reason',
    );
    due();
    await jobs.runProductionJobs(env);
    assert.equal(
      failed().length,
      1,
      'a repeat of the same failure does not ring again',
    );
    const attempt = h.sql
      .prepare(
        "SELECT failures,next_attempt_at-attempted_at pause FROM production_attempts WHERE job='sales'",
      )
      .get();
    assert.deepEqual(
      [attempt.failures, attempt.pause],
      [2, 3600000],
      'the second failure waits an hour',
    );
  } finally {
    h.close();
  }
});

test('an order whose invoice was mailed and sale booked is not checked again after a later refund', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: {
          sales: true,
          salesBookDinero: true,
          invoiceEmails: true,
        },
        syncIntervalMinutes: 15,
      }),
      'r1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const order = (n) => {
      const id = 'gid://shopify/Order/' + n;
      h.sql
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders',?,'2026-09-02T10:00:00Z',?)",
        )
        .run(
          id,
          JSON.stringify({
            id,
            name: '#' + n,
            test: false,
            cancelledAt: null,
            displayFulfillmentStatus: 'FULFILLED',
            displayFinancialStatus: 'PARTIALLY_REFUNDED',
            fulfillments: [
              { createdAt: '2026-09-03T10:00:00Z', status: 'SUCCESS' },
            ],
            currentTotalPriceSet: {
              shopMoney: { amount: '100.00', currencyCode: 'DKK' },
            },
          }),
        );
      h.sql
        .prepare(
          "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1',?,'DK','DKK')",
        )
        .run(id);
      return id;
    };
    const done = order(2683),
      open = order(2700);
    h.sql
      .prepare(
        "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders',?,'org','booked','v','{}')",
      )
      .run(done);
    h.sql
      .prepare(
        "INSERT INTO platform_invoices(company_id,webshop_id,external_id,id,fingerprint,status,r2_key,issuer_json,source_json) VALUES('company-a','shop-a1',?,'inv-2683','f','generated','k','{}','{}')",
      )
      .run(done);
    h.sql
      .prepare(
        "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','invoice','email','inv-2683','customer','accepted','v','{}')",
      )
      .run();
    const checked = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': {
        ...loader()('platform/order-markets.ts'),
        fillOrderMarkets: async () => 0,
      },
      './order-refunds': {
        ...loader()('platform/order-refunds.ts'),
        syncOrderRefunds: async () => ({ orders: 0, refunds: 0 }),
      },
      './invoices': {
        handleInvoices: async (req) => {
          checked.push((await req.json()).externalId);
          throw new HttpErrorForTest();
        },
      },
    });
    class HttpErrorForTest extends Error {}
    await load('platform/production-jobs.ts').runProductionJobs({
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
      PLATFORM_CUSTOMER_EMAIL: 'enabled',
    });
    assert.ok(checked.length > 0);
    assert.ok(
      checked.every((id) => id === open),
      'only the unfinished order is checked',
    );
  } finally {
    h.close();
  }
});

test('an unexpected error in an automatic run is logged with an ID shown in the run log, never its details', async () => {
  const h = harness();
  try {
    h.sql
      .prepare(
        "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES('company-a','shop-a1','shopify','a1.myshopify.com','x',CURRENT_TIMESTAMP)",
      )
      .run();
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './documents': { generatePayoutReport: async () => ({}) },
      './operations': {
        handleOperations: async () => {
          throw Error('internal detail with secret-token');
        },
      },
    });
    const logged = [],
      consoleError = console.error;
    console.error = (line) => logged.push(String(line));
    try {
      await load('platform/production-jobs.ts').runProductionJobs({
        ...h.env,
        PLATFORM_ENV: 'production',
        PLATFORM_EXTERNAL_WRITES: 'enabled',
      });
    } finally {
      console.error = consoleError;
    }
    const failed = h.sql
      .prepare(
        "SELECT module,message FROM operation_runs WHERE status='failed' AND module='auto.import.orders'",
      )
      .get();
    const id = failed.message.match(/Fejl-ID: ([a-f0-9]{8})$/)?.[1];
    assert.ok(id, failed.message);
    assert.doesNotMatch(failed.message, /secret-token/);
    const entry = JSON.parse(logged.find((line) => line.includes(id)));
    assert.equal(entry.job, 'auto.import.orders');
    assert.equal(entry.webshop, 'shop-a1');
    assert.match(entry.message, /internal detail/);
  } finally {
    h.close();
  }
});

test('a second automatic run that changes nothing adds no rows to the run log', async () => {
  const h = harness();
  try {
    h.sql
      .prepare(
        "INSERT INTO webshop_connections(company_id,webshop_id,provider,shop_domain,credentials_encrypted,verified_at) VALUES('company-a','shop-a1','shopify','a1.myshopify.com','x',CURRENT_TIMESTAMP)",
      )
      .run();
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './documents': { generatePayoutReport: async () => ({}) },
      './operations': {
        handleOperations: async () =>
          Response.json({
            count: 0,
            hasNextPage: false,
            endCursor: null,
            maxUpdatedAt: null,
            ids: [],
          }),
      },
    });
    const env = {
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    const run = load('platform/production-jobs.ts').runProductionJobs;
    const log = () =>
      h.sql
        .prepare(
          "SELECT count(*) rows,sum(repeats) runs FROM operation_runs WHERE status='success'",
        )
        .get();
    await run(env);
    const first = log();
    assert.ok(first.rows > 0);
    h.sql
      .prepare("UPDATE production_jobs SET next_run_at=0 WHERE job='runtime'")
      .run();
    await run(env);
    const second = log();
    assert.equal(second.rows, first.rows, 'no new rows');
    // Payouts and reports are read hourly, so not every job runs again within the same hour.
    assert.ok(second.runs > first.runs, 'but every run is counted');
  } finally {
    h.close();
  }
});

test('"Kræver handling" lists failed and uncertain posts, orders waiting for a market and refunds waiting for their sale', async () => {
  const h = harness();
  try {
    const db = h.sql,
      ago = (days) =>
        new Date(Date.now() - days * 86400000).toISOString().slice(0, 19) + 'Z';
    const order = (shop, n, days, extra = {}) =>
      db
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a',?,'orders',?,?,?)",
        )
        .run(
          shop,
          'gid://shopify/Order/' + n,
          ago(days),
          JSON.stringify({
            id: 'gid://shopify/Order/' + n,
            name: '#' + n,
            currentTotalPriceSet: {
              shopMoney: { amount: '100.00', currencyCode: 'DKK' },
            },
            ...extra,
          }),
        );
    const receipt = (shop, provider, module, id, phase) =>
      db
        .prepare(
          "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a',?,?,?,?,'org-1',?,'v','{}')",
        )
        .run(shop, provider, module, id, phase);
    const attempt = (shop, job, id, failures) =>
      db
        .prepare(
          "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a',?,?,?,?,?,?)",
        )
        .run(shop, job, id, Date.now() - 60000, Date.now() + 900000, failures);
    db.prepare(
      "INSERT INTO tier1_preferences(company_id,webshop_id,preferences_json,revision) VALUES('company-a','shop-a1',?,'r1')",
    ).run(JSON.stringify({ automation: { sales: true, refunds: true } }));
    // A failed sale with its reason, one that was booked by hand since, and a post that recovered (failures 0).
    order('shop-a1', 2701, 2);
    attempt('shop-a1', 'sales', 'gid://shopify/Order/2701', 3);
    db.prepare(
      "INSERT INTO record_events(company_id,webshop_id,provider,module,external_id,event,details_json) VALUES('company-a','shop-a1','shopify','orders','gid://shopify/Order/2701','error',?)",
    ).run(JSON.stringify({ stage: 'x', message: 'Momsen stemmer ikke.' }));
    order('shop-a1', 2702, 2);
    attempt('shop-a1', 'sales', 'gid://shopify/Order/2702', 1);
    receipt(
      'shop-a1',
      'shopify',
      'orders',
      'gid://shopify/Order/2702',
      'booked',
    );
    order('shop-a1', 2703, 2);
    attempt('shop-a1', 'sales', 'gid://shopify/Order/2703', 0);
    receipt(
      'shop-a1',
      'shopify',
      'orders',
      'gid://shopify/Order/2703',
      'booked',
    );
    // A stock regulation Dinero may not have received.
    receipt('shop-a1', 'shopify', 'stocktake', 'stocktake-1', 'uncertain');
    // A Swedish order without a Swedish market, and an old one beyond 90 days.
    order('shop-a1', 2704, 1);
    db.prepare(
      "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1','gid://shopify/Order/2704','SE','SEK')",
    ).run();
    order('shop-a1', 2705, 120);
    db.prepare(
      "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1','gid://shopify/Order/2705','SE','SEK')",
    ).run();
    // A two-day-old refund on an unbooked sale, and one on a booked sale (2703).
    const refund = (n, orderN, days) =>
      db
        .prepare(
          "INSERT INTO order_refunds(company_id,webshop_id,external_id,order_id,occurred_at,payload_json) VALUES('company-a','shop-a1',?,?,?,'{}')",
        )
        .run(
          'gid://shopify/Refund/' + n,
          'gid://shopify/Order/' + orderN,
          ago(days),
        );
    refund(9001, 2701, 2);
    refund(9003, 2703, 2);
    // Another webshop's failure is not shown.
    order('shop-a2', 2801, 1);
    attempt('shop-a2', 'sales', 'gid://shopify/Order/2801', 2);

    const get = async (user = 'local-a') =>
      (
        await h.request('/api/platform/tier1/shops/shop-a1/attention', { user })
      ).json();
    const data = await get();
    assert.deepEqual(data.counts, {
      failed: 1,
      uncertain: 1,
      market: 1,
      waiting: 1,
    });
    assert.equal(data.total, 4);
    const [failed, uncertain, market, waiting] = data.items;
    assert.equal(failed.title, 'Ordre #2701');
    assert.match(failed.detail, /^Momsen stemmer ikke\. Forsøgt 3 gange/);
    assert.equal(failed.view, 'orders');
    assert.deepEqual(
      [uncertain.title, uncertain.view],
      ['Lagerregulering stocktake-1', 'inventory'],
    );
    assert.deepEqual([market.title, market.view], ['Ordre #2704', 'settings']);
    assert.match(market.detail, /SE \(SEK\)/);
    assert.deepEqual(
      [waiting.title, waiting.view],
      ['Tilbagebetaling på ordre #2701', 'refunds'],
    );
    // Readers of the webshop see the same list; without automatic refunds and sales, the waiting kinds go.
    assert.equal((await get('local-reader')).total, 4);
    db.prepare(
      'UPDATE tier1_preferences SET preferences_json=\'{"automation":{}}\'',
    ).run();
    assert.deepEqual((await get()).counts, {
      failed: 1,
      uncertain: 1,
      market: 0,
      waiting: 0,
    });
    assert.equal(
      (
        await h.request('/api/platform/tier1/shops/shop-a1/attention', {
          user: 'local-a',
          method: 'POST',
          body: {},
        })
      ).status,
      400,
      'POST is "Prøv igen nu" and needs the posts to retry',
    );
  } finally {
    h.close();
  }
});

test('a Flatpay payout covering several settlements is read, checked, booked as one voucher and reported', async () => {
  const h = harness();
  try {
    const payment = {
      paymentID: '12346',
      merchantID: 'm',
      agreementNumber: '11',
      paidDate: '2026-10-05T00:00:00',
      currency: 'DKK',
      payoutAmount: 147,
      settlements: '56789, 56790',
    };
    const base = {
      merchantID: 'm',
      agreementNumber: '11',
      currency: 'DKK',
      transactions: '1',
      refundAmount: 0,
      chargeback: 0,
      rollingReserve: 0,
      rollingRelease: 0,
      addedSum: 0,
      deductedSum: 0,
      balanceTransfer: 0,
      reversals: 0,
    };
    const settlements = {
      56789: {
        ...base,
        settlementNumber: '56789',
        grossPurchase: 100,
        grossSettlement: 100,
        netPurchase: 100,
        netSettlement: 98,
        payout: 98,
        feeAmount: 2,
        deduction: 2,
      },
      56790: {
        ...base,
        settlementNumber: '56790',
        grossPurchase: 50,
        grossSettlement: 50,
        netPurchase: 50,
        netSettlement: 49,
        payout: 49,
        feeAmount: 1,
        deduction: 1,
      },
    };
    const tx = (id, number, gross, fee) => ({
      transactionID: id,
      settlementNumber: number,
      merchantID: 'm',
      agreementID: 'a',
      purchaseDate: '2026-10-03',
      transactionCode: 'Purchase',
      currency: 'DKK',
      grossAmount: gross,
      fees: fee,
      netAmount: gross - fee,
    });
    const transactions = {
      56789: [tx('9', '56789', 100, 2)],
      56790: [tx('10', '56790', 50, 1)],
    };
    h.sql
      .prepare(
        "INSERT INTO payment_connections(company_id,webshop_id,provider,identity,metadata_json,credentials_encrypted,start_date) VALUES('company-a','shop-a1','flatpay','f','{\"merchantID\":\"m\",\"agreementNumber\":\"11\",\"agreementId\":\"a\"}','x','2026-01-01')",
      )
      .run();
    let current = payment;
    const reads = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './connections': {
        unseal: async () => ({ username: 'u', password: 'p' }),
      },
      './flatpay-read': {
        flatpayRead: async (c, resource, q) => {
          reads.push(resource + ':' + q.SettlementNumber);
          return resource === 'payments'
            ? [current]
            : resource === 'settlements'
              ? [settlements[q.SettlementNumber]]
              : transactions[q.SettlementNumber];
        },
      },
    });
    const { readFlatpayPayout } = load('platform/flatpay-payout.ts');
    const read = await readFlatpayPayout(
      h.env,
      'company-a',
      'shop-a1',
      '12346',
      payment.settlements,
    );
    assert.deepEqual(reads, [
      'payments:56789',
      'settlements:56789',
      'transactions:56789',
      'settlements:56790',
      'transactions:56790',
    ]);
    assert.equal(read.settlements.length, 2);
    assert.equal(read.source.payment.settlements, '56789,56790');
    assert.deepEqual(
      read.source.transactions.map((t) => t.transactionID),
      ['10', '9'],
    );
    // The voucher is the bank payout, and the report holds both settlements.
    const { flatpayDraft } = load('platform/flatpay-draft.ts');
    const draft = flatpayDraft(read.payment, read.settlements, {
      bank: 55000,
      clearing: 55110,
      fees: 7220,
      flatpay: 55105,
    });
    assert.deepEqual([draft.gross, draft.fees, draft.net], [15000, 300, 14700]);
    const { buildFlatpayReport } = load('platform/flatpay-report.ts');
    assert.ok(
      (
        await pdfLib.PDFDocument.load(await buildFlatpayReport(read.source))
      ).getPageCount() >= 1,
    );
    // A payout whose settlement list changed since it was saved, or whose settlements do not make the payout, is refused.
    current = { ...payment, settlements: '56789' };
    await assert.rejects(
      () =>
        readFlatpayPayout(
          h.env,
          'company-a',
          'shop-a1',
          '12346',
          payment.settlements,
        ),
      /ændret/,
    );
    current = { ...payment, payoutAmount: 150 };
    await assert.rejects(
      () =>
        readFlatpayPayout(
          h.env,
          'company-a',
          'shop-a1',
          '12346',
          payment.settlements,
        ),
      // Shown to the user as the reason (409), not as an unexpected error with only an error ID.
      (error) =>
        error.status === 409 &&
        error.message ===
          'Flatpay: Afregningerne stemmer ikke med bankudbetalingen.',
    );
    await assert.rejects(
      () => readFlatpayPayout(h.env, 'company-a', 'shop-a1', '12346', 'x'),
      /kan ikke læses/,
    );
  } finally {
    h.close();
  }
});

test('"Prøv igen nu" queues failed posts for the next automatic run, only with the automation on and only for administrators', async () => {
  const h = harness();
  try {
    const db = h.sql;
    db.prepare(
      "INSERT INTO tier1_preferences(company_id,webshop_id,preferences_json,revision) VALUES('company-a','shop-a1',?,'r1')",
    ).run(JSON.stringify({ automation: { sales: true, payouts: true } }));
    db.prepare(
      "INSERT INTO production_jobs(company_id,webshop_id,job,next_run_at) VALUES('company-a','shop-a1','runtime',?)",
    ).run(Date.now() + 3600000);
    const attempt = db.prepare(
      "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a',?,?,?,?,?,?)",
    );
    attempt.run(
      'shop-a1',
      'flatpay',
      '12346',
      Date.now(),
      Date.now() + 86400000,
      5,
    );
    attempt.run(
      'shop-a1',
      'sales',
      'gid://shopify/Order/1',
      Date.now(),
      Date.now() + 86400000,
      0,
    );
    attempt.run(
      'shop-a2',
      'flatpay',
      '12346',
      Date.now(),
      Date.now() + 86400000,
      5,
    );
    const nextAttempt = (shop, job, id) =>
      db
        .prepare(
          'SELECT next_attempt_at n FROM production_attempts WHERE webshop_id=? AND job=? AND external_id=?',
        )
        .get(shop, job, id).n;
    const { retryAttention } = loader({ jose })('platform/attention.ts');
    const env = {
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    const result = await retryAttention(env, 'company-a', 'shop-a1', [
      { job: 'flatpay', externalId: '12346' },
      { job: 'sales', externalId: 'gid://shopify/Order/1' },
    ]);
    assert.deepEqual(
      result,
      { queued: 1, withinMinutes: 5 },
      'only the failed post is queued',
    );
    assert.equal(nextAttempt('shop-a1', 'flatpay', '12346'), 0);
    assert.ok(
      nextAttempt('shop-a1', 'sales', 'gid://shopify/Order/1') > Date.now(),
      'a post that has not failed is left alone',
    );
    assert.ok(
      nextAttempt('shop-a2', 'flatpay', '12346') > Date.now(),
      'another webshop is left alone',
    );
    assert.equal(
      db
        .prepare(
          "SELECT next_run_at n FROM production_jobs WHERE webshop_id='shop-a1' AND job='runtime'",
        )
        .get().n,
      0,
      'the webshop runs next',
    );
    // Off automation, bad input and environments without automatic runs are refused.
    await assert.rejects(
      () =>
        retryAttention(env, 'company-a', 'shop-a1', [
          { job: 'order_refunds', externalId: 'x' },
        ]),
      /slået fra/,
    );
    for (const bad of [
      [],
      [{ job: 'reports', externalId: 'x' }],
      [{ job: 'sales' }],
      [{ job: '__proto__', externalId: 'x' }],
      'x',
      Array(51).fill({ job: 'sales', externalId: 'x' }),
    ])
      await assert.rejects(
        () => retryAttention(env, 'company-a', 'shop-a1', bad),
        /Vælg de poster/,
      );
    await assert.rejects(
      () =>
        retryAttention(h.env, 'company-a', 'shop-a1', [
          { job: 'flatpay', externalId: '12346' },
        ]),
      /slået fra i dette miljø/,
    );
    // Over HTTP: readers cannot, the company administrator can (here refused only because dev has no automatic runs).
    const post = (user) =>
      h.request('/api/platform/tier1/shops/shop-a1/attention', {
        user,
        method: 'POST',
        body: {
          action: 'retry',
          items: [{ job: 'flatpay', externalId: '12346' }],
        },
      });
    assert.equal((await post('local-reader')).status, 403);
    assert.equal((await post('local-a')).status, 409);
    // The list says which job a failed post belongs to, for the button.
    assert.equal(
      (
        await (
          await h.request('/api/platform/tier1/shops/shop-a1/attention', {
            user: 'local-a',
          })
        ).json()
      ).items[0].job,
      'flatpay',
    );
  } finally {
    h.close();
  }
});

test('"Afvis" takes a checked post off the list and stops its automatic attempts until "Fortryd"', async () => {
  const h = harness();
  try {
    const db = h.sql;
    db.prepare(
      "INSERT INTO tier1_preferences(company_id,webshop_id,preferences_json,revision) VALUES('company-a','shop-a1',?,'r1')",
    ).run(JSON.stringify({ automation: { sales: true, payouts: true } }));
    db.prepare(
      "INSERT INTO production_attempts(company_id,webshop_id,job,external_id,attempted_at,next_attempt_at,failures) VALUES('company-a','shop-a1','flatpay','12346',?,?,5)",
    ).run(Date.now(), Date.now() + 86400000);
    db.prepare(
      "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders','gid://shopify/Order/2704',?,?)",
    ).run(
      new Date().toISOString(),
      JSON.stringify({
        id: 'gid://shopify/Order/2704',
        name: '#2704',
        currentTotalPriceSet: {
          shopMoney: { amount: '100.00', currencyCode: 'DKK' },
        },
      }),
    );
    db.prepare(
      "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1','gid://shopify/Order/2704','SE','SEK')",
    ).run();
    const url = '/api/platform/tier1/shops/shop-a1/attention';
    const list = async () => (await h.request(url, { user: 'local-a' })).json();
    const post = (body, user = 'local-a') =>
      h.request(url, { user, method: 'POST', body });
    const failed = { kind: 'failed', job: 'flatpay', externalId: '12346' },
      market = {
        kind: 'market',
        job: 'sales',
        externalId: 'gid://shopify/Order/2704',
      };
    assert.deepEqual((await list()).counts, {
      failed: 1,
      uncertain: 0,
      market: 1,
      waiting: 0,
    });
    // Readers cannot, and only posts on the list can be dismissed.
    assert.equal(
      (await post({ action: 'dismiss', items: [failed] }, 'local-reader'))
        .status,
      403,
    );
    assert.equal(
      (
        await post({
          action: 'dismiss',
          items: [{ ...failed, externalId: '999' }],
        })
      ).status,
      409,
    );
    assert.equal(
      (await post({ action: 'dismiss', items: [failed, market] })).status,
      200,
    );
    const after = await list();
    assert.equal(after.total, 0);
    assert.equal(after.dismissed, 2);
    // Their automatic attempts stop: the Flatpay payout, and the order's sale and invoice mail.
    const next = (job, id) =>
      db
        .prepare(
          "SELECT next_attempt_at n FROM production_attempts WHERE webshop_id='shop-a1' AND job=? AND external_id=?",
        )
        .get(job, id)?.n;
    assert.ok(next('flatpay', '12346') > Date.now() + 100 * 365 * 86400000);
    assert.ok(
      next('sales', 'gid://shopify/Order/2704') >
        Date.now() + 100 * 365 * 86400000,
    );
    assert.ok(
      next('invoice', 'gid://shopify/Order/2704') >
        Date.now() + 100 * 365 * 86400000,
    );
    // "Prøv igen nu" cannot bring a dismissed post back; only Fortryd can.
    const { retryAttention } = loader({ jose })('platform/attention.ts');
    const env = {
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    assert.equal(
      (
        await retryAttention(env, 'company-a', 'shop-a1', [
          { job: 'flatpay', externalId: '12346' },
        ])
      ).queued,
      0,
    );
    const shown = (
      await (await h.request(url + '?dismissed=1', { user: 'local-a' })).json()
    ).dismissed;
    assert.deepEqual(shown.map((d) => [d.title, d.dismissedBy]).sort(), [
      ['Ordre #2704', 'Testbruger'],
      ['Udbetaling 12346', 'Testbruger'],
    ]);
    const restored = await post({ action: 'restore', items: [failed] });
    assert.deepEqual(await restored.json(), { restored: 1 });
    assert.equal(next('flatpay', '12346'), 0, 'queued again');
    assert.deepEqual((await list()).counts, {
      failed: 1,
      uncertain: 0,
      market: 0,
      waiting: 0,
    });
    assert.equal((await list()).dismissed, 1);
    assert.equal((await post({ action: 'nope', items: [failed] })).status, 400);
  } finally {
    h.close();
  }
});

test('every Dinero line names the webshop, and a draft made before a rename can still be booked', async () => {
  const h = await productionSaleHarness();
  const automation = (key, value) =>
    h.sql
      .prepare(
        `UPDATE tier1_preferences SET preferences_json=json_set(preferences_json,'$.automation.${key}',json(?))`,
      )
      .run(value);
  try {
    automation('salesBookDinero', 'false');
    const inspected = await (await h.call('inspect')).json();
    await h.call('retry', inspected.version);
    assert.equal(h.receipt().phase, 'draft');
    const lines = JSON.parse(h.receipt().payload_json).voucher.Lines;
    assert.ok(lines.length > 1);
    assert.ok(lines.every((l) => l.Description.endsWith(' · Webshop A1')));
    assert.match(
      lines[0].Description,
      /^Tilgodehavende, ordre: \S+ · Webshop A1$/,
    );
    // The draft in Dinero keeps its text; a renamed webshop does not block booking it.
    h.sql
      .prepare("UPDATE webshops SET name='Nyt navn' WHERE id='shop-a1'")
      .run();
    automation('salesBookDinero', 'true');
    const again = await (await h.call('inspect')).json();
    assert.equal(again.phase, 'draft');
    await h.call('retry', again.version);
    assert.equal(h.receipt().phase, 'booked');
    assert.equal(h.posts, 1);
    assert.equal(h.books, 1);
    assert.deepEqual(
      JSON.parse(h.receipt().payload_json).voucher.Lines.map(
        (l) => l.Description,
      ),
      lines.map((l) => l.Description),
    );
  } finally {
    h.close();
  }
});

test('Dinero may round the VAT of a sales line differently by a few øre, never the amount incl. VAT', () => {
  const { verifyVoucher, vatRounding } = loader()('platform/dinero-sale.ts');
  const wanted = {
    VoucherDate: '2026-11-12',
    ExternalReference: 'sablen:sale:2736',
    Lines: [
      {
        Description: 'Tilgodehavende',
        AccountNumber: 5820,
        Amount: 204,
        AccountVatCode: 'none',
      },
      {
        Description: 'Produktsalg',
        AccountNumber: 1000,
        Amount: -204,
        AccountVatCode: 'U25',
      },
    ],
  };
  // Shopify rounded the VAT per order line (two lines of 102 kr: 20,40 each), Dinero rounds the group.
  const expected = [
    { net: 20400, tax: 0, gross: 20400 },
    { net: -16320, tax: -4080, gross: -20400 },
  ];
  const remote = (second, first = {}) => ({
    Guid: '12345678-1234-1234-1234-123456789abc',
    Status: 'Draft',
    Timestamp: 't',
    VoucherDate: wanted.VoucherDate,
    ExternalReference: wanted.ExternalReference,
    Lines: [
      {
        ...wanted.Lines[0],
        AmountExclVatValue: 204,
        VatAmountValue: 0,
        AmountInclVatValue: 204,
        ...first,
      },
      { ...wanted.Lines[1], ...second },
    ],
  });
  const line2 = /Dinero-linje 2/;
  // Dinero's own split, 1 øre from Shopify's: accepted.
  verifyVoucher(
    remote({
      AmountExclVatValue: -163.21,
      VatAmountValue: -40.79,
      AmountInclVatValue: -204,
    }),
    wanted,
    expected,
  );
  // The amount incl. VAT must match exactly.
  assert.throws(
    () =>
      verifyVoucher(
        remote({
          AmountExclVatValue: -163.21,
          VatAmountValue: -40.8,
          AmountInclVatValue: -204.01,
        }),
        wanted,
        expected,
      ),
    line2,
  );
  // Dinero's own split must add up.
  assert.throws(
    () =>
      verifyVoucher(
        remote({
          AmountExclVatValue: -163.2,
          VatAmountValue: -40.79,
          AmountInclVatValue: -204,
        }),
        wanted,
        expected,
      ),
    line2,
  );
  // More than the rounding tolerance is still refused.
  assert.throws(
    () =>
      verifyVoucher(
        remote({
          AmountExclVatValue: -163.5,
          VatAmountValue: -40.5,
          AmountInclVatValue: -204,
        }),
        wanted,
        expected,
      ),
    line2,
  );
  // A line without VAT must match exactly.
  assert.throws(
    () =>
      verifyVoucher(
        remote(
          {
            AmountExclVatValue: -163.2,
            VatAmountValue: -40.8,
            AmountInclVatValue: -204,
          },
          { AmountExclVatValue: 203.99, VatAmountValue: 0.01 },
        ),
        wanted,
        expected,
      ),
    /Dinero-linje 1/,
  );
  assert.equal(vatRounding('none', 20400), 0);
  assert.equal(vatRounding('u25', -20400), 3);
  assert.equal(vatRounding('u25', 500), 2);
});

test('a sale is booked when Dinero rounds the VAT by an øre, and a refused draft says why', async () => {
  const shifted = await productionSaleHarness();
  try {
    shifted.adjustRemote((remote) => {
      const line = remote.Lines.find((l) => l.AccountVatCode === 'U25');
      line.AmountExclVatValue =
        Math.round(line.AmountExclVatValue * 100 - 1) / 100;
      line.VatAmountValue = Math.round(line.VatAmountValue * 100 + 1) / 100;
    });
    const inspected = await (await shifted.call('inspect')).json();
    await shifted.call('retry', inspected.version);
    assert.equal(shifted.receipt().phase, 'booked');
    assert.equal(shifted.books, 1);
  } finally {
    shifted.close();
  }
  const refused = await productionSaleHarness();
  try {
    refused.adjustRemote((remote) => {
      const line = remote.Lines.find((l) => l.AccountVatCode === 'U25');
      line.AmountExclVatValue =
        Math.round(line.AmountExclVatValue * 100 - 50) / 100;
      line.VatAmountValue = Math.round(line.VatAmountValue * 100 + 50) / 100;
    });
    const inspected = await (await refused.call('inspect')).json();
    await assert.rejects(
      () => refused.call('retry', inspected.version),
      /uafklaret\. Dinero-linje 2 stemmer ikke med konto, moms og beløb/,
    );
    assert.equal(refused.receipt().phase, 'uncertain');
    assert.equal(refused.books, 0);
  } finally {
    refused.close();
  }
});

test('the webshop name on Dinero lines is short, on one line and left out when empty', () => {
  const { withWebshop, webshopLabel } = loader()('platform/dinero-sale.ts');
  const voucher = {
    VoucherDate: '2026-09-03',
    ExternalReference: 'x',
    Lines: [
      {
        Description: 'Udbetaling',
        AccountNumber: 1,
        Amount: 1,
        AccountVatCode: 'none',
      },
    ],
  };
  assert.equal(webshopLabel('  Sablen\n  DK '), 'Sablen DK');
  assert.equal(webshopLabel('x'.repeat(60)).length, 40);
  assert.equal(
    withWebshop(voucher, 'Sablen').Lines[0].Description,
    'Udbetaling · Sablen',
  );
  assert.equal(withWebshop(voucher, ' ').Lines[0].Description, 'Udbetaling');
  assert.equal(voucher.Lines[0].Description, 'Udbetaling');
});

test('the Shopify Payments payout report names the webshop on every page', async () => {
  const { buildPayoutReport } = loader({ jose, 'pdf-lib': pdfLib })(
    'platform/payout-pdf.ts',
  );
  const summary = Object.fromEntries(
    [
      'adjustmentsFee',
      'adjustmentsGross',
      'advanceFees',
      'advanceGross',
      'chargesFee',
      'chargesGross',
      'refundsFee',
      'refundsFeeGross',
      'reservedFundsFee',
      'reservedFundsGross',
      'retriedPayoutsFee',
      'retriedPayoutsGross',
      'usdcRebateCreditAmount',
    ].map((k) => [
      k,
      {
        amount:
          k === 'chargesGross'
            ? '100.00'
            : k === 'chargesFee'
              ? '2.00'
              : '0.00',
        currencyCode: 'DKK',
      },
    ]),
  );
  const bytes = await buildPayoutReport(
    {
      id: 'gid://shopify/ShopifyPaymentsPayout/77',
      issuedAt: '2026-09-03T10:00:00Z',
      status: 'PAID',
      transactionType: 'DEPOSIT',
      provider: 'shopify_payments',
      net: { amount: '98.00', currencyCode: 'DKK' },
      summary,
      transactions: [
        {
          type: 'CHARGE',
          processedAt: '2026-09-02T10:00:00Z',
          orderName: '#1001',
          amount: { amount: '100.00' },
          fee: { amount: '2.00' },
          net: { amount: '98.00' },
        },
      ],
    },
    'Firma ApS',
    undefined,
    'Webshop Æble',
  );
  // pdf-lib compresses each page and writes text as hex strings.
  const b = Buffer.from(bytes),
    pages = [];
  for (let i = b.indexOf('stream\n'); i !== -1;) {
    const end = b.indexOf('endstream', i);
    try {
      pages.push(
        zlib
          .inflateSync(b.subarray(i + 7, end), {
            finishFlush: zlib.constants.Z_SYNC_FLUSH,
          })
          .toString('latin1')
          .replace(/<([0-9A-Fa-f]+)>\s*Tj/g, (_, hex) =>
            Buffer.from(hex, 'hex').toString('latin1'),
          ),
      );
    } catch {
      /* not a content stream */
    }
    i = b.indexOf('stream\n', end + 9);
  }
  const text = pages.join('\n');
  assert.match(text, /Webshop: Webshop Æble/);
  assert.match(text, /Shopify Payments 77 · Webshop Æble/);
});

test('orders on payment terms: terms and payments are read from Shopify, and each payment moves the amount off Debitorer', async () => {
  const load = loader();
  const { paymentTermsOf, normalizePayment, paymentVoucher } = load(
    'platform/order-payments.ts',
  );
  assert.equal(paymentTermsOf(null), null);
  assert.deepEqual(
    paymentTermsOf({
      paymentTermsName: 'Net 30',
      translatedName: 'Netto 30 dage',
      paymentTermsType: 'NET',
      dueInDays: 30,
      paymentSchedules: {
        nodes: [
          {
            dueAt: '2026-10-01T10:00:00Z',
            completedAt: '2026-09-20T10:00:00Z',
          },
          { dueAt: '2026-11-01T10:00:00Z', completedAt: null },
        ],
      },
    }),
    {
      name: 'Netto 30 dage',
      type: 'NET',
      dueInDays: 30,
      dueAt: '2026-11-01T10:00:00Z',
    },
    'the first open payment is the one due',
  );
  const order = { id: 'gid://shopify/Order/7', name: '#1007' };
  const tx = (patch) => ({
    id: 'gid://shopify/OrderTransaction/70',
    kind: 'SALE',
    status: 'SUCCESS',
    test: false,
    gateway: 'manual',
    formattedGateway: 'Bankoverførsel',
    manualPaymentGateway: true,
    processedAt: '2026-10-20T09:00:00Z',
    amountSet: { shopMoney: { amount: '1250.00', currencyCode: 'DKK' } },
    ...patch,
  });
  for (const ignored of [
    { kind: 'AUTHORIZATION' },
    { kind: 'REFUND' },
    { status: 'FAILURE' },
    { test: true },
  ])
    assert.equal(normalizePayment(order, tx(ignored)), null);
  const manual = normalizePayment(order, tx({}));
  assert.deepEqual(
    [manual.amount, manual.manual, manual.name, manual.problem],
    [125000, true, 'Bankoverførsel', null],
  );
  assert.match(
    normalizePayment(order, tx({ gateway: 'gift_card' })).problem,
    /gavekort/,
  );
  assert.match(
    normalizePayment(
      order,
      tx({
        amountSet: { shopMoney: { amount: '10.00', currencyCode: 'SEK' } },
      }),
    ).problem,
    /valuta/,
  );
  const accounts = { bank: '58000 - Bank', clearing: '55000 - Mellemregning' };
  const toBank = paymentVoucher(
    manual,
    '2026-10-20',
    '5800 - Debitorer',
    accounts,
  );
  assert.deepEqual(toBank.voucher.Lines, [
    {
      Description: 'Indbetaling, ordre: #1007',
      AccountNumber: 58000,
      BalancingAccountNumber: 5800,
      Amount: 1250,
      AccountVatCode: 'none',
      BalancingAccountVatCode: 'none',
    },
  ]);
  assert.deepEqual(toBank.expected, [{ net: 125000, tax: 0, gross: 125000 }]);
  const card = normalizePayment(
    order,
    tx({ gateway: 'shopify_payments', manualPaymentGateway: false }),
  );
  assert.equal(
    paymentVoucher(card, '2026-10-20', '5800 - Debitorer', accounts).voucher
      .Lines[0].AccountNumber,
    55000,
    'a gateway payment goes to the clearing account its payout clears',
  );
  assert.throws(
    () => paymentVoucher(manual, '2026-10-20', '58000 - Bank', accounts),
    /Debitorkontoen må ikke være den samme/,
  );
  assert.throws(
    () => paymentVoucher(card, '2026-10-20', '', accounts),
    /debitorkonto/,
  );

  // The receivables account replaces the clearing account only for orders on payment terms, and only when chosen.
  let reply = { order: { id: order.id, paymentTerms: null } },
    asked = 0;
  const types = load('platform/types.ts');
  const shopify = loader({
    './invoice-source': {
      shopAccess: async () => ({}),
      orderQuery: async (access, query) => {
        asked++;
        assert.match(query, /ToolboxPaymentTerms/);
        if (reply === 'denied')
          throw new types.HttpError(
            409,
            'Shopify kunne ikke hente ordrens betalingsbetingelser. (Shopify: ACCESS_DENIED – feltet order.paymentTerms kræver read_payment_terms)',
          );
        return reply;
      },
    },
    './types': types,
  })('platform/order-payments.ts');
  const company = { clearing: '55000 - Mellemregning', goodsVat: '1000' };
  assert.deepEqual(await shopify.saleAccounts({}, order.id, company), {
    accounts: company,
    receivable: null,
  });
  assert.equal(asked, 0, 'Shopify is not asked without a receivables account');
  const chosen = { ...company, receivables: '5800 - Debitorer' };
  assert.deepEqual(await shopify.saleAccounts({}, order.id, chosen), {
    accounts: chosen,
    receivable: null,
  });
  reply = {
    order: {
      id: order.id,
      paymentTerms: {
        paymentTermsName: 'Net 14',
        translatedName: 'Netto 14 dage',
        paymentTermsType: 'NET',
        dueInDays: 14,
        paymentSchedules: { nodes: [{ dueAt: '2026-11-03T10:00:00Z' }] },
      },
    },
  };
  assert.deepEqual(await shopify.saleAccounts({}, order.id, chosen), {
    accounts: { ...chosen, clearing: '5800 - Debitorer' },
    receivable: {
      account: '5800 - Debitorer',
      terms: 'Netto 14 dage',
      dueAt: '2026-11-03T10:00:00Z',
    },
  });
  reply = 'denied';
  assert.equal(await shopify.readPaymentTerms({}, order.id), undefined);
  await assert.rejects(
    shopify.saleAccounts({}, order.id, chosen),
    /read_payment_terms/,
    'without access the sale is not booked on a guess',
  );
});

test('payments are read only for orders whose sale is on Debitorer, once per payment status, and booked from Debitorer to the bank', async () => {
  const shop = 'shop-a1',
    orderId = 'gid://shopify/Order/7',
    txId = 'gid://shopify/OrderTransaction/70';
  let reads = 0;
  const transactions = [
    {
      id: txId,
      kind: 'SALE',
      status: 'SUCCESS',
      test: false,
      gateway: 'manual',
      formattedGateway: 'Bankoverførsel',
      manualPaymentGateway: true,
      processedAt: '2026-10-20T09:00:00Z',
      amountSet: { shopMoney: { amount: '1250.00', currencyCode: 'DKK' } },
    },
  ];
  const network = async (url, opt) => {
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    const { query, variables } = JSON.parse(opt.body);
    if (!query.includes('ToolboxOrderPayments'))
      throw Error('unexpected request');
    reads++;
    return Response.json({
      data: { order: { id: variables.id, name: '#1007', transactions } },
    });
  };
  const h = harness(jose, network),
    env = { ...h.env, PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32) };
  try {
    await testShopConnections(h, env);
    const status = (value) =>
      h.sql
        .prepare(
          "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a',?,'orders',?,'2026-10-06T10:00:00Z',?) ON CONFLICT DO UPDATE SET payload_json=excluded.payload_json",
        )
        .run(
          shop,
          orderId,
          JSON.stringify({
            id: orderId,
            name: '#1007',
            displayFinancialStatus: value,
            currentTotalPriceSet: refundMoney('1250.00'),
          }),
        );
    status('PENDING');
    const sale = (receivable) =>
      h.sql
        .prepare(
          "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a',?,'shopify','orders',?,'123','booked','v',?) ON CONFLICT DO UPDATE SET payload_json=excluded.payload_json",
        )
        .run(shop, orderId, JSON.stringify(receivable ? { receivable } : {}));
    const { syncOrderPayments } = loader({ jose, fetch: network })(
      'platform/order-payments.ts',
    );
    sale(null);
    assert.deepEqual(await syncOrderPayments(env, 'company-a', shop), {
      orders: 0,
      payments: 0,
    });
    assert.equal(
      reads,
      0,
      'a sale on the clearing account has no payments to book',
    );
    sale({ account: '5800 - Debitorer', terms: 'Netto 14 dage', dueAt: null });
    assert.deepEqual(await syncOrderPayments(env, 'company-a', shop), {
      orders: 1,
      payments: 1,
    });
    assert.deepEqual(await syncOrderPayments(env, 'company-a', shop), {
      orders: 0,
      payments: 0,
    });
    const age = () =>
      h.sql.exec(
        "UPDATE order_payment_checks SET checked_at=datetime('now','-7 hours')",
      );
    age();
    assert.equal(
      (await syncOrderPayments(env, 'company-a', shop)).orders,
      1,
      'an order not paid in full is read again after 6 hours (a second instalment keeps PARTIALLY_PAID)',
    );
    status('PAID');
    assert.equal(
      (await syncOrderPayments(env, 'company-a', shop)).orders,
      1,
      'a changed payment status is read again',
    );
    age();
    assert.equal(
      (await syncOrderPayments(env, 'company-a', shop)).orders,
      0,
      'a paid order is not read again',
    );
    assert.equal(reads, 3);
    assert.equal(
      h.sql
        .prepare(
          "SELECT count(*) n FROM record_events WHERE module='order_payments' AND event='imported'",
        )
        .get().n,
      1,
    );

    // Booking: Debitorer (the account on the sale's receipt) to the bank for a manual payment.
    const mapping = {
      clearing: '55000 - Mellemregning',
      bank: '58000 - Bank',
      receivables: '5800 - Debitorer',
    };
    h.sql
      .prepare(
        'INSERT INTO accounting_mapping(company_id,accounts_json) VALUES(?,?)',
      )
      .run('company-a', JSON.stringify(mapping));
    h.sql
      .prepare(
        "INSERT INTO accounting_connections(company_id,organization_id,credentials_encrypted,revision,chart_json) VALUES('company-a','123','synthetic','revision1','[]')",
      )
      .run();
    h.sql
      .prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)')
      .run(
        'company-a',
        shop,
        JSON.stringify({ automation: { sales: true, salesBookDinero: true } }),
        'revision1',
      );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', shop, provider, '2026-09-01');
    const chart = ['55000', '58000', '5800'].map((number) => ({
      number,
      name: number,
      vatCode: '',
      kind: 'entry',
      hidden: false,
    }));
    const posted = [];
    let remote;
    const client = async (path, method, body) => {
      if (method === 'GET') return structuredClone(remote);
      if (path === 'vouchers/manuel') {
        posted.push(body);
        remote = {
          ...body,
          Guid: '12345678-1234-1234-1234-123456789abc',
          Status: 'Draft',
          Timestamp: 't1',
          Lines: body.Lines.map((line) => ({
            ...line,
            AmountExclVatValue: line.Amount,
            VatAmountValue: 0,
            AmountInclVatValue: line.Amount,
          })),
        };
        return { Guid: remote.Guid };
      }
      if (path.endsWith('/book')) {
        remote.Status = 'Booked';
        remote.VoucherNumber = 7;
        remote.Timestamp = 't2';
        return remote;
      }
      throw Error('Unexpected request');
    };
    const { handleProductionOther } = loader({
      jose,
      'pdf-lib': pdfLib,
      fetch: network,
      './connections': { unseal: async () => ({ organizationId: '123' }) },
      './dinero-read': { readDineroAccounts: async () => chart },
      './dinero-write': { dineroClient: async () => client },
    })('platform/production-proposals.ts');
    const production = {
      ...env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    };
    const call = async (action, version) =>
      (
        await handleProductionOther(
          new Request('https://portal.example.test/x', {
            method: 'POST',
            headers: {
              origin: 'https://portal.example.test',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              kind: 'order_payment',
              externalId: txId,
              action,
              version,
              confirmed: true,
            }),
          }),
          production,
          { id: 'local-a', email: 'a@example.test', platformAdmin: false },
          'company-a',
          shop,
          'order_payment',
        )
      ).json();
    const inspected = await call('inspect');
    assert.equal(inspected.phase, 'prepared', JSON.stringify(inspected));
    const booked = await call('retry', inspected.version);
    assert.equal(booked.phase, 'booked', JSON.stringify(booked));
    assert.equal(posted.length, 1);
    assert.equal(posted[0].ExternalReference, 'wtb:shop-a1:orderpayment:70');
    assert.equal(posted[0].VoucherDate, '2026-10-20');
    assert.deepEqual(
      posted[0].Lines.map((l) => [
        l.AccountNumber,
        l.BalancingAccountNumber,
        l.Amount,
      ]),
      [[58000, 5800, 1250]],
    );
    assert.match(
      posted[0].Lines[0].Description,
      /^Indbetaling, ordre: #1007 · /,
    );
  } finally {
    h.close();
  }
});

test('an unpaid invoice on payment terms shows the terms, due date and where to pay; a paid one does not', async () => {
  const { buildInvoicePdf } = loader({ 'pdf-lib': pdfLib })(
    'platform/invoice-pdf.ts',
  );
  const { exampleInvoice } = loader()('platform/invoice-design.ts');
  const issuer = (payment) => ({
    name: 'Eksempelhandel ApS',
    address: 'Testvej 12, 8000 Aarhus C',
    cvr: '12345678',
    contact: 'faktura@example.test',
    design: { accent: '#ad8030', layout: 'classic', footer: '', payment },
  });
  const text = async (order, payment) => {
    const b = Buffer.from(await buildInvoicePdf(order, issuer(payment))),
      pages = [];
    for (let i = b.indexOf('stream\n'); i !== -1;) {
      const end = b.indexOf('endstream', i);
      try {
        pages.push(
          zlib
            .inflateSync(b.subarray(i + 7, end), {
              finishFlush: zlib.constants.Z_SYNC_FLUSH,
            })
            .toString('latin1')
            .replace(/<([0-9A-Fa-f]+)>\s*Tj/g, (_, hex) =>
              Buffer.from(hex, 'hex').toString('latin1'),
            ),
        );
      } catch {
        /* not a content stream */
      }
      i = b.indexOf('stream\n', end + 9);
    }
    return pages.join('\n');
  };
  const unpaid = {
    ...exampleInvoice(),
    displayFinancialStatus: 'PENDING',
    paymentTerms: { name: 'Netto 14 dage', dueAt: '2026-11-03T10:00:00Z' },
  };
  const shown = await text(unpaid, 'Reg.nr. 1234 · Kontonr. 1234567890');
  assert.match(shown, /AFVENTER BETALING/);
  assert.match(shown, /Betalingsbetingelser: Netto 14 dage/);
  assert.match(shown, /Forfaldsdato: 3\.11\.2026/);
  assert.match(shown, /Reg\.nr\. 1234 · Kontonr\. 1234567890/);
  const paid = await text(
    { ...unpaid, displayFinancialStatus: 'PAID' },
    'Reg.nr. 1234',
  );
  assert.doesNotMatch(paid, /Forfaldsdato|Reg\.nr\./);
  const plain = await text(
    { ...exampleInvoice(), displayFinancialStatus: 'PENDING' },
    'Reg.nr. 1234',
  );
  assert.doesNotMatch(
    plain,
    /Forfaldsdato|Reg\.nr\./,
    'payment details are only for orders on payment terms',
  );
});

test('a sale on payment terms is booked on Debitorer when a receivables account is chosen, other sales as before', async () => {
  for (const [receivables, terms, account] of [
    ['', { paymentTermsName: 'Net 14', paymentTermsType: 'NET' }, 55000],
    ['5800', null, 55000],
    ['5800', { paymentTermsName: 'Net 14', paymentTermsType: 'NET' }, 5800],
  ]) {
    const h = await productionSaleHarness();
    try {
      h.sql
        .prepare(
          "UPDATE accounting_mapping SET accounts_json=json_set(accounts_json,'$.receivables',?)",
        )
        .run(receivables);
      h.setPaymentTerms(terms);
      const inspected = await (await h.call('inspect')).json();
      assert.equal(inspected.phase, 'prepared', JSON.stringify(inspected));
      const payload = JSON.parse(h.receipt().payload_json);
      assert.equal(payload.voucher.Lines[0].AccountNumber, account);
      assert.match(payload.voucher.Lines[0].Description, /^Tilgodehavende/);
      assert.deepEqual(
        payload.receivable ?? null,
        account === 5800
          ? { account: '5800', terms: 'Net 14', dueAt: null }
          : null,
      );
    } finally {
      h.close();
    }
  }
});

test('the schedule books payments of orders on payment terms once their sale is on Debitorer, never a foreign one', async () => {
  const h = harness();
  try {
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      'shop-a1',
      JSON.stringify({
        automation: { sales: true, salesBookDinero: true },
        syncIntervalMinutes: 15,
      }),
      'r1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', 'shop-a1', provider, '2026-09-01');
    const payment = (n, country, sale, problem = null) => {
      const id = 'gid://shopify/OrderTransaction/' + n,
        orderId = 'gid://shopify/Order/' + n;
      h.sql
        .prepare(
          "INSERT INTO order_payments(company_id,webshop_id,external_id,order_id,occurred_at,payload_json) VALUES('company-a','shop-a1',?,?,'2026-09-20T10:00:00Z',?)",
        )
        .run(
          id,
          orderId,
          JSON.stringify({ id, orderId, orderName: '#' + n, problem }),
        );
      h.sql
        .prepare(
          "INSERT INTO order_markets(company_id,webshop_id,external_id,country,currency) VALUES('company-a','shop-a1',?,?,'DKK')",
        )
        .run(orderId, country);
      if (sale)
        h.sql
          .prepare(
            "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders',?,'org','booked','v',?)",
          )
          .run(
            orderId,
            JSON.stringify(
              sale === 'receivable' ? { receivable: { account: '5800' } } : {},
            ),
          );
    };
    payment(1, 'DK', 'receivable');
    payment(2, 'DK', null);
    payment(3, 'SE', 'receivable');
    payment(4, 'DK', 'clearing');
    payment(
      5,
      'DK',
      'receivable',
      'Betaling med gavekort bogføres ikke automatisk.',
    );
    const booked = [];
    const load = loader({
      jose,
      'pdf-lib': pdfLib,
      './order-markets': {
        ...loader()('platform/order-markets.ts'),
        fillOrderMarkets: async () => 0,
      },
      './order-payments': {
        ...loader()('platform/order-payments.ts'),
        syncOrderPayments: async () => ({ orders: 0, payments: 0 }),
      },
      './production-proposals': {
        handleProductionOther: async (req, env, actor, company, shop, kind) => {
          const b = await req.json();
          booked.push(
            kind + ':' + b.externalId.split('/').pop() + ':' + b.action,
          );
          return Response.json({
            phase: b.action === 'inspect' ? 'prepared' : 'booked',
            version: 'v',
          });
        },
      },
    });
    await load('platform/production-jobs.ts').runProductionJobs({
      ...h.env,
      PLATFORM_ENV: 'production',
      PLATFORM_EXTERNAL_WRITES: 'enabled',
    });
    assert.deepEqual(booked, [
      'order_payment:1:inspect',
      'order_payment:1:retry',
    ]);
    const runs = h.sql
      .prepare(
        "SELECT module,status,message FROM operation_runs WHERE module LIKE '%order_payments%' ORDER BY started_at",
      )
      .all();
    assert.ok(
      runs.every((r) => r.status === 'success'),
      JSON.stringify(runs),
    );
  } finally {
    h.close();
  }
});

test('an order cancelled after its sale was booked, without ever being paid, is credited in full and never mailed', async () => {
  const { normalizeRefund, unpaidCancellation } = loader()(
    'platform/order-refunds.ts',
  );
  // As #2731: authorised, captures failed, cancelled; Shopify records the cancellation as a refund without money.
  const transactions = [
    { kind: 'AUTHORIZATION', status: 'SUCCESS', test: false },
    { kind: 'CAPTURE', status: 'FAILURE', test: false },
    { kind: 'VOID', status: 'FAILURE', test: false },
  ];
  const order = {
    id: 'gid://shopify/Order/2731',
    name: '#2731',
    cancelledAt: '2026-11-12T12:38:51Z',
    taxesIncluded: true,
    totalPriceSet: refundMoney('379.00'),
    transactions,
    shippingLines: {
      nodes: [
        {
          title: 'PakkeShop',
          discountedPriceSet: refundMoney('50.00'),
          taxLines: [{ priceSet: refundMoney('10.00') }],
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  };
  const cancel = shopifyRefund({
    id: 7,
    lines: [['Champagnesabel', '329.00', '65.80']],
    transactions: [],
  });
  const found = unpaidCancellation(order, [cancel]);
  assert.equal(found.refund, cancel);
  assert.equal(found.single, true);
  const credit = normalizeRefund(order, cancel, 1, true);
  assert.equal(credit.problem, null);
  assert.equal(credit.cancellation, true);
  assert.equal(credit.full, true);
  assert.equal(credit.gross, 37900);
  assert.deepEqual(credit.gateways, [
    { gateway: '', name: 'Annulleret, intet betalt', amount: 37900 },
  ]);
  assert.deepEqual(
    credit.lines.map((l) => [l.kind, l.net, l.tax]),
    [
      ['goods', 26320, 6580],
      ['shipping', 4000, 1000],
    ],
    'the shipping the sale included is credited too',
  );
  // Without the cancellation flag, a refund without money is still not a refund.
  assert.equal(normalizeRefund(order, cancel, 1), null);
  // A paid order, or one not cancelled, is handled by the ordinary refunds.
  assert.equal(
    unpaidCancellation(
      {
        ...order,
        transactions: [
          ...transactions,
          { kind: 'CAPTURE', status: 'SUCCESS', test: false },
        ],
      },
      [cancel],
    ),
    null,
  );
  assert.equal(
    unpaidCancellation({ ...order, cancelledAt: null }, [cancel]),
    null,
  );
  // Shipping Shopify returned as an adjustment is not added twice.
  const adjusted = normalizeRefund(
    order,
    shopifyRefund({
      id: 7,
      lines: [['Champagnesabel', '329.00', '65.80']],
      adjustments: [['SHIPPING_REFUND', '50.00', '10.00']],
      transactions: [],
    }),
    1,
    true,
  );
  assert.equal(adjusted.problem, null);
  assert.equal(adjusted.gross, 37900);
  // An edited order: what the cancellation returns is credited (the booking checks it against the booked sale).
  assert.equal(
    normalizeRefund(
      { ...order, totalPriceSet: refundMoney('500.00') },
      cancel,
      1,
      true,
    ).gross,
    37900,
  );
  // The voucher reverses the sale on the clearing account and says it is a cancellation.
  const { refundVoucher } = loader()('platform/refund-voucher.ts');
  const voucher = refundVoucher(
    {
      transactionId: credit.id,
      orderName: '#2731',
      date: '2026-11-12',
      gross: credit.gross,
      parts: credit.lines.map((l) => ({
        kind: l.kind,
        net: l.net,
        tax: l.tax,
        description: l.title,
      })),
      cancellation: true,
    },
    {
      clearing: '55110',
      vatCode: 'U25',
      noVatCode: 'none',
      refundGoodsVat: '1000',
      refundGoodsNoVat: '1050',
      refundShippingVat: '1350',
      refundShippingNoVat: '1300',
      refundServicesVat: '1400',
      refundServicesNoVat: '1450',
    },
  ).voucher;
  assert.deepEqual(
    voucher.Lines.map((l) => [l.AccountNumber, l.Amount]),
    [
      [55110, -379],
      [1000, 329],
      [1350, 50],
    ],
  );
  assert.equal(voucher.Lines[0].Description, 'Annullering, ordre: #2731');
  // Items back in stock: the sale's cost of goods is moved back to the inventory account.
  assert.equal(credit.restocked, true);
  const restockedVoucher = refundVoucher(
    {
      transactionId: credit.id,
      orderName: '#2731',
      date: '2026-11-12',
      gross: credit.gross,
      parts: credit.lines.map((l) => ({
        kind: l.kind,
        net: l.net,
        tax: l.tax,
        description: l.title,
      })),
      cancellation: true,
      inventory: { account: 5530, adjustment: 1610, cost: 12000 },
    },
    {
      clearing: '55110',
      vatCode: 'U25',
      noVatCode: 'none',
      refundGoodsVat: '1000',
      refundGoodsNoVat: '1050',
      refundShippingVat: '1350',
      refundShippingNoVat: '1300',
      refundServicesVat: '1400',
      refundServicesNoVat: '1450',
    },
  );
  assert.deepEqual(restockedVoucher.voucher.Lines.at(-1), {
    Description: 'Vareforbrug tilbageført, ordre: #2731',
    AccountNumber: 1610,
    BalancingAccountNumber: 5530,
    Amount: -120,
    AccountVatCode: 'none',
    BalancingAccountVatCode: 'none',
  });
  assert.deepEqual(restockedVoucher.expected.at(-1), {
    net: -12000,
    tax: 0,
    gross: -12000,
  });
  const restock = (types) =>
    normalizeRefund(
      order,
      {
        ...cancel,
        refundLineItems: {
          nodes: types.map((restockType) => ({
            ...cancel.refundLineItems.nodes[0],
            restockType,
            subtotalSet: refundMoney('164.50'),
            totalTaxSet: refundMoney('32.90'),
          })),
          pageInfo: { hasNextPage: false },
        },
      },
      1,
      true,
    ).restocked;
  assert.equal(restock(['NO_RESTOCK', 'NO_RESTOCK']), false);
  assert.equal(restock(['RETURN', 'NO_RESTOCK']), null);
  assert.equal(restock(['CANCEL', 'RETURN']), true);

  // The sync reads a cancelled order once its sale is booked, and its credit note is never mailed.
  const network = async (url, opt) => {
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    const { query, variables } = JSON.parse(opt.body);
    if (!query.includes('ToolboxOrderRefunds'))
      throw Error('unexpected request');
    return Response.json({
      data: { order: { ...order, id: variables.id, refunds: [cancel] } },
    });
  };
  const h = harness(jose, network),
    env = { PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32) };
  try {
    await testShopConnections(h, env);
    h.sql
      .prepare(
        "INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES('company-a','shop-a1','orders','gid://shopify/Order/2731','2026-11-11T22:02:59Z',?)",
      )
      .run(
        JSON.stringify({
          id: 'gid://shopify/Order/2731',
          name: '#2731',
          cancelledAt: '2026-11-12T12:38:51Z',
          totalRefundedSet: refundMoney('0.0'),
        }),
      );
    const { syncOrderRefunds } = loader({ jose, fetch: network })(
      'platform/order-refunds.ts',
    );
    const sync = () =>
      syncOrderRefunds({ ...h.env, ...env }, 'company-a', 'shop-a1');
    assert.deepEqual(
      await sync(),
      { orders: 0, refunds: 0 },
      'a cancelled order whose sale is not booked needs nothing',
    );
    h.sql
      .prepare(
        "INSERT INTO production_receipts(company_id,webshop_id,provider,module,external_id,destination,phase,version,payload_json) VALUES('company-a','shop-a1','shopify','orders','gid://shopify/Order/2731','dinero','booked','1','{}')",
      )
      .run();
    assert.deepEqual(await sync(), { orders: 1, refunds: 1 });
    assert.deepEqual(await sync(), { orders: 0, refunds: 0 });
    const stored = JSON.parse(
      h.sql.prepare('SELECT payload_json FROM order_refunds').get()
        .payload_json,
    );
    assert.equal(stored.cancellation, true);
    assert.equal(stored.gross, 37900);
    const { sendCreditNote } = loader({
      jose,
      fetch: network,
      'pdf-lib': pdfLib,
    })('platform/credit-notes.ts');
    assert.deepEqual(
      await sendCreditNote(
        { ...h.env, ...env },
        { id: 'local-a' },
        'company-a',
        'shop-a1',
        stored.id,
      ),
      { sent: false },
    );
  } finally {
    h.close();
  }
});

test('exchange differences: per foreign order, at the order rate, gains and losses, plausible only, and summed beyond 40 orders', () => {
  const { exchangeDifferences, exchangeDifferenceMovements } = loader()(
    'platform/exchange-differences.ts',
  );
  const dkk = (amount) => ({ amount, currencyCode: 'DKK' });
  const charge = (id, amount, orderId) => ({
    id,
    type: 'CHARGE',
    processedAt: '2026-11-10T10:00:00Z',
    amount: dkk(amount),
    fee: dkk('0.00'),
    net: dkk(amount),
    sourceType: 'CHARGE',
    orderId,
    orderName: null,
    adjustmentReason: null,
  });
  const detail = (
    tx,
    orderId,
    name,
    currency,
    paid,
    shopTotal,
    foreignTotal,
  ) => [
    'gid://shopify/OrderTransaction/' + tx,
    {
      id: 'gid://shopify/OrderTransaction/' + tx,
      amountSet: {
        shopMoney: dkk('0'),
        presentmentMoney: { amount: paid, currencyCode: currency },
      },
      order: {
        id: 'gid://shopify/Order/' + orderId,
        name,
        presentmentCurrencyCode: currency,
        totalPriceSet: {
          shopMoney: dkk(shopTotal),
          presentmentMoney: { amount: foreignTotal, currencyCode: currency },
        },
      },
    },
  ];
  const transactions = [
    charge('1', '481.94', '2736'), // #2736: 715.50 SEK booked as 481.82 kr.
    charge('2', '200.00', '1'), // a Danish order
    charge('3', '99.50', '3'), // 100 EUR order in two payments, the rate fell
    charge('4', '647.00', '3'),
    charge('5', '900.00', '4'), // far beyond a rate movement: left for a manual look
    { ...charge('6', '-50.00', '2736'), type: 'REFUND' },
  ];
  const sources = new Map([
    ['1', '11'],
    ['2', '12'],
    ['3', '13'],
    ['4', '14'],
    ['5', '15'],
    ['6', '16'],
  ]);
  const details = new Map([
    detail('11', '2736', '#2736', 'SEK', '715.5', '481.82', '715.5'),
    [
      'gid://shopify/OrderTransaction/12',
      {
        id: 'gid://shopify/OrderTransaction/12',
        amountSet: { presentmentMoney: dkk('200.00') },
        order: {
          id: 'gid://shopify/Order/1',
          name: '#1',
          presentmentCurrencyCode: 'DKK',
          totalPriceSet: {
            shopMoney: dkk('200.00'),
            presentmentMoney: dkk('200.00'),
          },
        },
      },
    ],
    detail('13', '3', '#3', 'EUR', '13.40', '746.80', '100.00'),
    detail('14', '3', '#3', 'EUR', '86.60', '746.80', '100.00'),
    detail('15', '4', '#4', 'EUR', '100.00', '746.80', '100.00'),
    detail('16', '2736', '#2736', 'SEK', '74.50', '481.82', '715.5'),
  ]);
  const found = exchangeDifferences(transactions, sources, details);
  assert.deepEqual(
    found.map((x) => [x.orderName, x.booked, x.realized, x.difference]),
    [
      ['#2736', 48182, 48194, 12],
      // 13.40 EUR → 100.07 kr. and 86.60 EUR → 646.73 kr. at the order's rate: 746.80 booked, 746.50 paid out.
      ['#3', 74680, 74650, -30],
    ],
  );
  assert.deepEqual(
    exchangeDifferenceMovements(found, 55000, 3640).map((x) => [
      x.label,
      x.amount,
      x.account,
      x.balancing,
    ]),
    [
      ['Kursdifference, ordre: #2736', 12, 55000, 3640],
      ['Kursdifference, ordre: #3', -30, 55000, 3640],
    ],
  );
  const many = Array.from({ length: 41 }, (_, i) => ({
    orderId: String(i),
    orderName: '#' + i,
    booked: 1000,
    realized: 1001,
    difference: 1,
  }));
  assert.deepEqual(exchangeDifferenceMovements(many, 55000, 3640), [
    {
      label: 'Kursdifferencer, 41 ordrer',
      amount: 41,
      account: 55000,
      balancing: 3640,
    },
  ]);
  assert.deepEqual(
    exchangeDifferences(transactions, new Map(), details),
    [],
    'without Shopify naming the order transaction nothing is guessed',
  );
  // Three payments of 5 SEK on an order of 15 SEK booked as 10.00 kr.: rounded once, so 10.00 kr. paid out is no difference.
  const thirds = [21, 22, 23].map((n) =>
    charge(String(n), n === 21 ? '3.34' : '3.33', '5'),
  );
  const thirdDetails = new Map(
    [21, 22, 23].map((n) =>
      detail(String(100 + n), '5', '#5', 'SEK', '5.00', '10.00', '15.00'),
    ),
  );
  const thirdSources = new Map(
    [21, 22, 23].map((n) => [String(n), String(100 + n)]),
  );
  assert.deepEqual(exchangeDifferences(thirds, thirdSources, thirdDetails), []);
  assert.deepEqual(
    exchangeDifferences(
      transactions,
      sources,
      details,
      'DKK',
      new Set(['gid://shopify/OrderTransaction/11']),
    ).map((x) => x.orderName),
    ['#3'],
    'a payment moved from Debitorer at its own DKK amount has no difference',
  );
});

test('a Shopify Payments payout books each foreign order exchange difference only when an account for it is chosen', async () => {
  const shop = 'shop-a1',
    payoutId = 'gid://shopify/ShopifyPaymentsPayout/88';
  const { payoutSummaryFields } = loader()('platform/payout-calculations.ts');
  const summary = Object.fromEntries(
    payoutSummaryFields.map((f) => [
      f,
      { amount: '0.00', currencyCode: 'DKK' },
    ]),
  );
  summary.chargesGross.amount = '681.94';
  summary.chargesFee.amount = '10.00';
  const payout = {
    id: payoutId,
    issuedAt: '2026-11-12T08:00:00Z',
    status: 'PAID',
    transactionType: 'DEPOSIT',
    net: { amount: '671.94', currencyCode: 'DKK' },
    summary,
  };
  let transactionReads = 0;
  const network = async (url, opt) => {
    if (url.endsWith('/oauth/access_token'))
      return Response.json({ access_token: 'fixture' });
    if (url.includes('/balance/transactions.json'))
      return Response.json({
        transactions: [
          ['1', '481.94', '6.00', '475.94', 2736, 9001],
          ['2', '200.00', '4.00', '196.00', 2737, 9002],
        ].map(([id, amount, fee, net, order, source]) => ({
          id,
          type: 'charge',
          test: false,
          payout_id: 88,
          currency: 'DKK',
          amount,
          fee,
          net,
          source_type: 'charge',
          source_order_id: order,
          source_order_transaction_id: source,
          processed_at: '2026-11-10T10:00:00Z',
        })),
      });
    const { query, variables } = JSON.parse(opt.body);
    assert.doesNotMatch(query, /mutation/);
    if (query.includes('ToolboxProductionPayout'))
      return Response.json({ data: { node: payout } });
    if (query.includes('PayoutOrderNames'))
      return Response.json({
        data: {
          nodes: [
            { id: 'gid://shopify/Order/2736', name: '#2736' },
            { id: 'gid://shopify/Order/2737', name: '#2737' },
          ],
        },
      });
    if (query.includes('ToolboxPayoutOrderTransactions')) {
      transactionReads++;
      assert.deepEqual(variables.ids, [
        'gid://shopify/OrderTransaction/9001',
        'gid://shopify/OrderTransaction/9002',
      ]);
      const order = (id, currency, shopTotal, foreignTotal) => ({
        id: 'gid://shopify/Order/' + id,
        name: '#' + id,
        presentmentCurrencyCode: currency,
        totalPriceSet: {
          shopMoney: { amount: shopTotal, currencyCode: 'DKK' },
          presentmentMoney: { amount: foreignTotal, currencyCode: currency },
        },
      });
      return Response.json({
        data: {
          nodes: [
            {
              id: 'gid://shopify/OrderTransaction/9001',
              amountSet: {
                shopMoney: { amount: '481.94', currencyCode: 'DKK' },
                presentmentMoney: { amount: '715.5', currencyCode: 'SEK' },
              },
              order: order('2736', 'SEK', '481.82', '715.5'),
            },
            {
              id: 'gid://shopify/OrderTransaction/9002',
              amountSet: {
                shopMoney: { amount: '200.00', currencyCode: 'DKK' },
                presentmentMoney: { amount: '200.00', currencyCode: 'DKK' },
              },
              order: order('2737', 'DKK', '200.00', '200.00'),
            },
          ],
        },
      });
    }
    throw Error('unexpected request ' + query);
  };
  const h = harness(jose, network),
    objects = new Map(),
    env = {
      ...h.env,
      PLATFORM_CREDENTIALS_KEY: 'ab'.repeat(32),
      PLATFORM_DOCUMENTS: {
        put: async (k, b) => objects.set(k, new Uint8Array(b)),
        get: async (k) =>
          objects.has(k)
            ? {
                size: objects.get(k).length,
                etag: 'e',
                arrayBuffer: async () => objects.get(k).buffer,
              }
            : null,
      },
    };
  try {
    await testShopConnections(h, env);
    h.sql
      .prepare(
        'INSERT INTO operation_snapshots(company_id,webshop_id,module,external_id,occurred_at,payload_json) VALUES(?,?,?,?,?,?)',
      )
      .run(
        'company-a',
        shop,
        'payouts',
        payoutId,
        payout.issuedAt,
        JSON.stringify(payout),
      );
    h.sql
      .prepare(
        'INSERT INTO accounting_mapping(company_id,accounts_json) VALUES(?,?)',
      )
      .run(
        'company-a',
        JSON.stringify({
          clearing: '55000 - Mellemregning',
          shopifyPaymentsClearing: '55010 - Shopify Payments',
          fees: '7220 - Gebyrer',
          bank: '58000 - Bank',
        }),
      );
    h.sql
      .prepare(
        "INSERT INTO accounting_connections(company_id,organization_id,credentials_encrypted,revision,chart_json) VALUES('company-a','123','synthetic','revision1','[]')",
      )
      .run();
    h.sql.prepare('INSERT INTO tier1_preferences VALUES(?,?,?,?)').run(
      'company-a',
      shop,
      JSON.stringify({
        automation: { payouts: true, payoutsBookDinero: true },
      }),
      'revision1',
    );
    for (const provider of ['shopify', 'dinero'])
      h.sql
        .prepare(
          'INSERT INTO booking_start_dates(company_id,webshop_id,provider,start_date) VALUES(?,?,?,?)',
        )
        .run('company-a', shop, provider, '2026-09-01');
    const chart = ['55000', '55010', '7220', '58000', '3640'].map((number) => ({
      number,
      name: number,
      vatCode: '',
      kind: 'entry',
      hidden: false,
    }));
    const { handleProductionOther } = loader({
      jose,
      'pdf-lib': pdfLib,
      fetch: network,
      './connections': { unseal: async () => ({ organizationId: '123' }) },
      './dinero-read': { readDineroAccounts: async () => chart },
      './dinero-write': {
        dineroClient: async () => {
          throw Error('no writes in this test');
        },
      },
    })('platform/production-proposals.ts');
    const inspect = async () => {
      h.sql.prepare('DELETE FROM production_receipts').run();
      const r = await handleProductionOther(
        new Request('https://portal.example.test/x', {
          method: 'POST',
          headers: {
            origin: 'https://portal.example.test',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            kind: 'payout',
            externalId: payoutId,
            action: 'inspect',
          }),
        }),
        {
          ...env,
          PLATFORM_ENV: 'production',
          PLATFORM_EXTERNAL_WRITES: 'enabled',
        },
        { id: 'local-a', email: 'a@example.test', platformAdmin: false },
        'company-a',
        shop,
        'payout',
      );
      assert.equal(r.status, 200, await r.clone().text());
      const row = h.sql
        .prepare('SELECT payload_json FROM production_receipts')
        .get();
      return JSON.parse(row.payload_json).voucher.Lines.map((l) => [
        l.Description.replace(/ · .*$/, ''),
        l.AccountNumber,
        l.BalancingAccountNumber,
        l.Amount,
      ]);
    };
    const before = [
      ['Shopify 88 - Betalinger', 55010, 55000, 681.94],
      ['Shopify 88 - Gebyrer', 7220, 55010, 10],
      ['Shopify 88 - Udbetaling', 58000, 55010, 671.94],
    ];
    assert.deepEqual(await inspect(), before);
    assert.equal(
      transactionReads,
      0,
      'without the account Shopify is not asked',
    );
    h.sql
      .prepare(
        "UPDATE accounting_mapping SET accounts_json=json_set(accounts_json,'$.exchangeDifferences','3640 - Kursdifferencer')",
      )
      .run();
    assert.deepEqual(await inspect(), [
      ...before,
      ['Shopify 88 - Kursdifference, ordre: #2736', 55000, 3640, 0.12],
    ]);
    assert.equal(transactionReads, 1);
  } finally {
    h.close();
  }
});
