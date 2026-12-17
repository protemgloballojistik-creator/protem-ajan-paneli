const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
const LLM_API_KEY = process.env.LLM_API_KEY;
const LLM_MODEL = process.env.LLM_MODEL || "gemini-2.5-flash";

// İsteğe bağlı WhatsApp Cloud API ayarları
const WA_TOKEN = process.env.WHATSAPP_TOKEN;
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_ID;
const WA_TO_PHONE = process.env.WHATSAPP_TO_PHONE;

const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
    : null;

async function callLLM(systemPrompt, userInput) {
  if (!LLM_API_KEY) {
    return `[Simülasyon Çıktısı - LLM_API_KEY tanımlı değil]\nTalimat: ${systemPrompt}\nGirdi: ${userInput}`;
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${LLM_MODEL}:generateContent?key=${LLM_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userInput }] }]
      })
    }
  );

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || "LLM isteği başarısız oldu.");
  }
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "Boş yanıt döndü.";
}

async function sendWhatsAppMessage(text) {
  if (!WA_TOKEN || !WA_PHONE_ID || !WA_TO_PHONE) return false;

  const res = await fetch(`https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${WA_TOKEN}`
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: WA_TO_PHONE,
      type: "text",
      text: { body: text.slice(0, 3800) }
    })
  });

  return res.ok;
}

app.get("/health", (req, res) => {
  res.json({ ok: true, dbConfigured: Boolean(supabase), llmConfigured: Boolean(LLM_API_KEY) });
});

app.get("/api/agents", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Supabase ortam değişkenleri eksik." });
  const { data, error } = await supabase.from("agents").select("*").order("step_order", { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.patch("/api/agents/:id", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Supabase ortam değişkenleri eksik." });
  const { name, role, system_prompt, step_order, is_active } = req.body;
  const { data, error } = await supabase
    .from("agents")
    .update({
      name,
      role,
      system_prompt,
      step_order,
      is_active,
      updated_at: new Date().toISOString()
    })
    .eq("id", req.params.id)
    .select()
    .single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post("/api/runs", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Supabase ortam değişkenleri eksik." });
  const { scenario_input } = req.body;
  if (!scenario_input || !scenario_input.trim()) {
    return res.status(400).json({ error: "Senaryo metni gerekli." });
  }

  const { data: run, error: runErr } = await supabase
    .from("runs")
    .insert({ scenario_input: scenario_input.trim(), status: "running", step_outputs: [] })
    .select()
    .single();

  if (runErr) return res.status(500).json({ error: runErr.message });

  try {
    const { data: agents, error: agErr } = await supabase
      .from("agents")
      .select("*")
      .eq("is_active", true)
      .order("step_order", { ascending: true });

    if (agErr) throw new Error(agErr.message);
    if (!agents || agents.length === 0) throw new Error("Aktif ajan bulunamadı.");

    let currentInput = scenario_input.trim();
    const stepOutputs = [];

    for (const agent of agents) {
      const promptWithContext = `Senaryo: ${scenario_input.trim()}\n\nÖnceki Adım / Girdi:\n${currentInput}`;
      const output = await callLLM(agent.system_prompt, promptWithContext);
      stepOutputs.push({
        agent_id: agent.id,
        agent_name: agent.name,
        step_order: agent.step_order,
        output
      });
      currentInput = output;
    }

    const finalDraft = currentInput;

    await supabase
      .from("runs")
      .update({ status: "awaiting_approval", step_outputs: stepOutputs })
      .eq("id", run.id);

    const waSent = await sendWhatsAppMessage(
      `📋 *Yeni Rapor Onay Bekliyor*\nRun ID: ${run.id}\n\n${finalDraft}\n\nPanelden onaylayabilir veya reddedebilirsin.`
    );

    const { data: approval, error: appErr } = await supabase
      .from("approvals")
      .insert({
        run_id: run.id,
        draft_report: finalDraft,
        status: "pending",
        whatsapp_sent: waSent
      })
      .select()
      .single();

    if (appErr) throw new Error(appErr.message);

    res.json({ run_id: run.id, status: "awaiting_approval", step_outputs: stepOutputs, approval });
  } catch (err) {
    await supabase.from("runs").update({ status: "failed" }).eq("id", run.id);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/approvals", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Supabase ortam değişkenleri eksik." });
  const { data, error } = await supabase
    .from("approvals")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post("/api/approvals/:id/decision", async (req, res) => {
  if (!supabase) return res.status(500).json({ error: "Supabase ortam değişkenleri eksik." });
  const { decision } = req.body;
  if (!["approved", "rejected"].includes(decision)) {
    return res.status(400).json({ error: "Geçersiz karar." });
  }

  const { data: approval, error } = await supabase
    .from("approvals")
    .update({ status: decision, decided_at: new Date().toISOString() })
    .eq("id", req.params.id)
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });

  if (approval.run_id) {
    await supabase
      .from("runs")
      .update({
        status: decision === "approved" ? "completed" : "failed",
        completed_at: new Date().toISOString()
      })
      .eq("id", approval.run_id);
  }

  if (decision === "approved") {
    await sendWhatsAppMessage(`✅ *Rapor Onaylandı*\n\n${approval.draft_report}`);
  }

  res.json(approval);
});

app.get("/", (req, res) => {
  res.send(`<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Ajan Kontrol & Onay Paneli</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #0f172a; color: #f8fafc; }
    .box { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    input, textarea, select, button { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 10px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; }
    button { cursor: pointer; background: #2563eb; border: none; font-weight: 600; }
    button.approve { background: #16a34a; width: auto; padding: 8px 14px; margin-right: 8px; }
    button.reject { background: #dc2626; width: auto; padding: 8px 14px; }
    pre { white-space: pre-wrap; background: #0b1120; padding: 10px; border-radius: 8px; font-size: 13px; }
  </style>
</head>
<body>
  <h2>Ajan Kontrol & Onay Paneli</h2>

  <div class="box">
    <h3>Senaryo Çalıştır</h3>
    <textarea id="scenario" rows="3" placeholder="Örn: İstanbul'dan Almanya'ya parsiyel sevkiyat planı ve risk kontrolü yap"></textarea>
    <button onclick="runScenario()">Çalıştır ve Onaya Gönder</button>
    <pre id="runResult">Henüz çalıştırma yapılmadı.</pre>
  </div>

  <div class="box">
    <h3>Onay Bekleyen / Son Raporlar</h3>
    <div id="approvalsList">Yükleniyor...</div>
  </div>

  <div class="box">
    <h3>Ajan Görevleri</h3>
    <div id="agentsList">Yükleniyor...</div>
  </div>

  <script>
    async function loadData() {
      const [agRes, apRes] = await Promise.all([fetch('/api/agents'), fetch('/api/approvals')]);
      const agents = await agRes.json();
      const approvals = await apRes.json();

      document.getElementById('agentsList').innerHTML = (Array.isArray(agents) ? agents : []).map(a => \`
        <div class="box">
          <strong>#\${a.step_order} - \${a.name}</strong> (\${a.is_active ? 'Aktif' : 'Pasif'})
          <input id="role-\${a.id}" value="\${(a.role || '').replace(/"/g, '&quot;')}" />
          <textarea id="prompt-\${a.id}" rows="3">\${a.system_prompt || ''}</textarea>
          <button onclick="saveAgent('\${a.id}', '\${a.name.replace(/'/g, "\\\\'")}', \${a.step_order}, \${a.is_active})">Görevi Kaydet</button>
        </div>
      \`).join('') || 'Ajan bulunamadı.';

      document.getElementById('approvalsList').innerHTML = (Array.isArray(approvals) ? approvals : []).map(ap => \`
        <div class="box">
          <div><strong>Durum:</strong> \${ap.status} | <strong>WhatsApp:</strong> \${ap.whatsapp_sent ? 'Gönderildi' : 'Bekliyor / Ayarlanmadı'}</div>
          <pre>\${ap.draft_report}</pre>
          \${ap.status === 'pending' ? \`
            <button class="approve" onclick="decide('\${ap.id}', 'approved')">Onayla</button>
            <button class="reject" onclick="decide('\${ap.id}', 'rejected')">Reddet</button>
          \` : ''}
        </div>
      \`).join('') || 'Onay kaydı yok.';
    }

    async function saveAgent(id, name, step_order, is_active) {
      const role = document.getElementById('role-' + id).value;
      const system_prompt = document.getElementById('prompt-' + id).value;
      await fetch('/api/agents/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, role, system_prompt, step_order, is_active })
      });
      await loadData();
    }

    async function runScenario() {
      const scenario_input = document.getElementById('scenario').value;
      document.getElementById('runResult').textContent = 'Ajanlar çalışıyor...';
      const res = await fetch('/api/runs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario_input })
      });
      const data = await res.json();
      document.getElementById('runResult').textContent = JSON.stringify(data, null, 2);
      await loadData();
    }

    async function decide(id, decision) {
      await fetch('/api/approvals/' + id + '/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
      await loadData();
    }

    loadData();
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log("Sunucu port üzerinde çalışıyor:", PORT);
});