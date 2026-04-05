const express = require('express');
const mongoose = require('mongoose');
const axios = require('axios');

const app = express();
app.use(express.json());

// ==========================================
// 0. HALAMAN UTAMA (ROOT URL)
// ==========================================
app.get('/', (req, res) => {
  res.send('Payment Gateway Central API is Running 🚀');
});

// ==========================================
// 1. SETUP KONEKSI MONGODB (SERVERLESS OPTIMIZED)
// ==========================================
const MONGODB_URI = process.env.MONGODB_URI;

let cached = global.mongoose;
if (!cached) {
  cached = global.mongoose = { conn: null, promise: null };
}

async function connectDB() {
  if (cached.conn) return cached.conn;
  if (!MONGODB_URI) throw new Error('MONGODB_URI belum di-setting!');
  
  if (!cached.promise) {
    cached.promise = mongoose.connect(MONGODB_URI).then((mongoose) => mongoose);
  }
  cached.conn = await cached.promise;
  return cached.conn;
}

// ==========================================
// 2. SKEMA DATABASE (MODELS)
// ==========================================
const projectSchema = new mongoose.Schema({
  projectName: String,
  apiKey: String,
  webhookUrl: String
});

const transactionSchema = new mongoose.Schema({
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
  externalId: String,
  nominalAsli: Number,
  nominalUnik: Number,
  status: { type: String, default: 'PENDING' }, // PENDING, SUCCESS, EXPIRED
  createdAt: { type: Date, default: Date.now },
  expiredAt: Date
});

// Mencegah OverwriteModelError di Vercel
const Project = mongoose.models.Project || mongoose.model('Project', projectSchema);
const Transaction = mongoose.models.Transaction || mongoose.model('Transaction', transactionSchema);

// ==========================================
// 3. ENDPOINT API
// ==========================================

// Endpoint A: Membuat Tagihan Baru (Dipanggil oleh Web Kedai)
app.post('/api/create-invoice', async (req, res) => {
  await connectDB();
  const apiKey = req.headers['x-api-key'];
  const { externalId, nominalAsli } = req.body;

  try {
    // Cek apakah API Key valid
    const project = await Project.findOne({ apiKey });
    if (!project) return res.status(401).json({ error: 'API Key tidak valid' });

    // Generate nominal unik (Tambahkan angka random 1 - 100)
    const randomCode = Math.floor(Math.random() * 100) + 1;
    let nominalUnik = parseInt(nominalAsli) + randomCode;

    // Pastikan nominal unik ini belum dipakai di transaksi PENDING lainnya
    let isDuplicate = await Transaction.findOne({ nominalUnik, status: 'PENDING' });
    while (isDuplicate) {
      nominalUnik = parseInt(nominalAsli) + Math.floor(Math.random() * 100) + 1;
      isDuplicate = await Transaction.findOne({ nominalUnik, status: 'PENDING' });
    }

    // Hitung waktu kadaluarsa (15 Menit dari sekarang)
    const expiredAt = new Date(Date.now() + 15 * 60000);

    // Simpan ke database
    const newTx = await Transaction.create({
      projectId: project._id,
      externalId,
      nominalAsli,
      nominalUnik,
      expiredAt
    });

    res.json({
      status: 'success',
      message: 'Tagihan berhasil dibuat',
      data: {
        externalId: newTx.externalId,
        nominalAsli: newTx.nominalAsli,
        nominalUnik: newTx.nominalUnik, // INI YANG DIJADIKAN QRIS
        expiredAt: newTx.expiredAt
      }
    });

  } catch (error) {
    res.status(500).json({ error: 'Terjadi kesalahan server' });
  }
});

// Endpoint B: Menerima Notifikasi dari HP Android (Tumbal)
app.post('/api/notify', async (req, res) => {
  await connectDB();
  const { nominal_masuk } = req.body;
  
  // (Opsional) Tambahkan sistem keamanan password/token khusus dari HP Androidmu di sini

  try {
    // Cari transaksi PENDING yang sesuai dengan nominal uang masuk
    const transaction = await Transaction.findOne({ 
      nominalUnik: nominal_masuk, 
      status: 'PENDING' 
    }).populate('projectId');

    if (!transaction) {
      return res.status(404).json({ message: 'Nominal tidak dikenali atau sudah expired' });
    }

    // Ubah status jadi SUCCESS
    transaction.status = 'SUCCESS';
    await transaction.save();

    // TEMBAK WEBHOOK KE APLIKASI KLIEN (Web Kedai)
    const project = transaction.projectId;
    if (project && project.webhookUrl) {
      // Eksekusi webhook secara asynchronous agar server tidak tertahan
      axios.post(project.webhookUrl, {
        status: 'PAID',
        externalId: transaction.externalId,
        nominalDibayar: transaction.nominalUnik
      }).catch(err => console.error(`Webhook gagal ke ${project.webhookUrl}:`, err.message));
    }

    res.json({ status: 'success', message: 'Pembayaran dikonfirmasi, webhook dikirim!' });

  } catch (error) {
    res.status(500).json({ error: 'Terjadi kesalahan server' });
  }
});

// Endpoint C: Cron Job untuk mengubah status menjadi EXPIRED
// Endpoint ini akan ditembak oleh cron-job.org setiap 1 menit
app.get('/api/cron/expire-checker', async (req, res) => {
  await connectDB();
  try {
    const now = new Date();
    // Cari dan update semua yang PENDING dan waktunya sudah lewat expiredAt
    const result = await Transaction.updateMany(
      { status: 'PENDING', expiredAt: { $lt: now } },
      { $set: { status: 'EXPIRED' } }
    );
    res.json({ status: 'success', updatedCount: result.modifiedCount });
  } catch (error) {
    res.status(500).json({ error: 'Terjadi kesalahan server' });
  }
});

// Wajib untuk Vercel (Export app, bukan app.listen)
module.exports = app;
