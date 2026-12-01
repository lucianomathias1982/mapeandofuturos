// Página do pedido: situação e download do Mapa, sem login.
// O acesso exige o número do pedido E o código da sessão de pagamento da Stripe (s=cs_…),
// que só quem pagou recebe no endereço de retorno. Sem os dois, nada é revelado.
//   GET ?pedido=MF-…&s=cs_…&acao=status  → { estado, primeiroNome, emailEnviado }
//   GET ?pedido=MF-…&s=cs_…&acao=baixar  → o PDF
import Stripe from "stripe";
import { lerPedido, salvarPedido, lerPdf, LIMITE_TENTATIVAS } from "../../lib/pedidos.mjs";
import { dispararProcessamento } from "../../lib/processar.mjs";


const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const PRONTO = new Set(["aprovado", "entregando", "entregue", "falha_entrega"]);

function estadoDe(p) {
  if (PRONTO.has(p.status)) return "pronto";
  if (p.status === "em_revisao") return "em_revisao";
  if (p.status === "aguardando_pagamento") return "aguardando_pagamento";
  if (p.status === "pagamento_falhou" || p.status === "expirado") return "pagamento_nao_concluido";
  if (p.status === "falha_geracao" && (p.tentativasGeracao || 0) >= LIMITE_TENTATIVAS) return "erro";
  return "preparando"; // pago, gerando, falha_geracao com novas tentativas
}

export default async (req) => {
  const u = new URL(req.url);
  const id = u.searchParams.get("pedido"), s = u.searchParams.get("s") || "";
  let p = await lerPedido(id);
  if (!p || !s || !p.stripeSession || p.stripeSession !== s) return json({ erro: "Pedido não encontrado." }, 404);

  // Se o aviso da Stripe ainda não chegou, confirma o pagamento direto com ela.
  if (p.status === "aguardando_pagamento" && !process.env.MF_MEMORIA) {
    try {
      const sess = await new Stripe(process.env.STRIPE_SECRET_KEY).checkout.sessions.retrieve(s);
      if (sess.payment_status === "paid") {
        p = await salvarPedido(p, "pago", { pagoEm: new Date().toISOString(), valorPago: (sess.amount_total || 0) / 100, confirmadoPor: "pagina" });
        await dispararProcessamento(p.orderId);
      }
    } catch (e) { console.error("consulta à Stripe falhou", e.message); }
  }
  // Pedido pago parado há mais de 20 segundos: dá um novo empurrão (o processamento é idempotente).
  if (p.status === "pago" && Date.now() - Date.parse(p.pagoEm || p.atualizadoEm || 0) > 20000) await dispararProcessamento(p.orderId);

  const estado = estadoDe(p);
  if (u.searchParams.get("acao") === "baixar") {
    if (estado !== "pronto") return json({ erro: "O Mapa ainda não está pronto." }, 409);
    const pdf = await lerPdf(p.orderId);
    if (!pdf) return json({ erro: "O Mapa ainda não está pronto." }, 409);
    await salvarPedido(p, null, { downloads: (p.downloads || 0) + 1, ultimoDownloadEm: new Date().toISOString() });
    const primeiro = String(p.nome).trim().split(/\s+/)[0].normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z]/g, "");
    return new Response(pdf, { headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="Mapa de Potenciais e Caminhos - ${primeiro || "Mapa"}.pdf"`,
      "cache-control": "no-store"
    } });
  }
  return json({
    estado,
    primeiroNome: String(p.nome).trim().split(/\s+/)[0],
    emailEnviado: p.canal === "email" && p.status === "entregue",
    email: p.email
  });
};
