require("dotenv").config();
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const AWS = require("aws-sdk");

const app = express();
app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
});

AWS.config.update({
  region: process.env.AWS_REGION,
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
});

const s3 = new AWS.S3();
const textract = new AWS.Textract();

function normalizeMoney(str) {
  if (!str) return null;
  const n = Number(String(str).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function summaryFieldMap(summaryFields = []) {
  const m = {};
  for (const f of summaryFields) {
    const k = f?.Type?.Text;
    const v = f?.ValueDetection?.Text;
    if (k && v) m[k] = v;
  }
  return m;
}

function extractLineItems(expenseDoc) {
  const groups = expenseDoc?.LineItemGroups || [];
  const items = [];

  for (const g of groups) {
    const lineItems = g?.LineItems || [];
    for (const li of lineItems) {
      const fields = li?.LineItemExpenseFields || [];
      const fMap = {};
      for (const f of fields) {
        const k = f?.Type?.Text;
        const v = f?.ValueDetection?.Text;
        if (k && v) fMap[k] = v;
      }

      const name = fMap.ITEM || fMap.DESCRIPTION || fMap.PRODUCT_CODE || null;
      const price = normalizeMoney(fMap.PRICE) ?? normalizeMoney(fMap.AMOUNT) ?? null;
      const quantity = normalizeMoney(fMap.QUANTITY);

      if (!name && price == null) continue;

      items.push({
        name: name || "Item",
        price,
        quantity: Number.isFinite(quantity) ? quantity : null,
        rawFields: fMap,
      });
    }
  }
  return items;
}

app.get("/health", (req, res) => res.json({ ok: true }));

app.post("/receipt/parse", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Missing image file (field name must be 'image')" });
    }

    const key = `receipts/${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`;

    await s3
      .putObject({
        Bucket: process.env.S3_BUCKET,
        Key: key,
        Body: req.file.buffer,
        ContentType: req.file.mimetype || "image/jpeg",
      })
      .promise();

    const out = await textract
      .analyzeExpense({
        Document: { S3Object: { Bucket: process.env.S3_BUCKET, Name: key } },
      })
      .promise();

    const doc = out?.ExpenseDocuments?.[0];
    const sMap = summaryFieldMap(doc?.SummaryFields || []);

    const merchant = sMap.VENDOR_NAME || sMap.SUPPLIER_NAME || null;
    const total = normalizeMoney(sMap.TOTAL);
    const tax = normalizeMoney(sMap.TAX);
    const date = sMap.INVOICE_RECEIPT_DATE || sMap.DATE || null;
    const time = sMap.TIME || null;

    const items = extractLineItems(doc);

    res.json({ merchant, date, time, total, tax, items, s3Key: key });
  } catch (e) {
    res.status(500).json({ error: "Parse failed", details: String(e) });
  }
});

app.listen(process.env.PORT || 5050, () => {
  console.log(`Backend running on http://localhost:${process.env.PORT || 5050}`);
});
