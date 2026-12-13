"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.iniciarGoogle = iniciarGoogle;
exports.callbackGoogle = callbackGoogle;
const crypto_1 = __importDefault(require("crypto"));
const connection_1 = require("../database/connection");
const crypto_2 = require("../utils/crypto");
const UserCadastroController_1 = __importDefault(require("./UserCadastroController"));
// Login com Google via Supabase Auth (PKCE). O front so abre GET /login/google.
// Variaveis: SUPABASE_URL, SUPABASE_ANON_KEY, API_URL (endereco desta API)
// e GOOGLE_FRONT_URL (pagina do front que recebe o resultado).
const COOKIE = 'google_verifier';
const config = () => {
    const { SUPABASE_URL, SUPABASE_ANON_KEY, API_URL, GOOGLE_FRONT_URL } = process.env;
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !API_URL || !GOOGLE_FRONT_URL)
        return null;
    return {
        supabase: SUPABASE_URL.replace(/\/+$/, ''),
        chave: SUPABASE_ANON_KEY,
        api: API_URL.replace(/\/+$/, ''),
        front: GOOGLE_FRONT_URL
    };
};
const cookie = (valor, segundos, api) => `${COOKIE}=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${segundos}` +
    (api.startsWith('https://') ? '; Secure' : '');
// O resultado vai depois do # para o token nao aparecer em logs de servidor
const voltar = (res, front, dados) => res.redirect(`${front}#${new URLSearchParams(dados).toString()}`);
// Conta nova nasce sem pagamento (pago = FALSE). O perfil Premium ja nasce vencido,
// para o admin conseguir liberar pelo "renovar".
async function criarConta(email, nome) {
    const base = nome.trim().slice(0, 40) || email.split('@')[0].slice(0, 40);
    await (0, connection_1.transaction)(async (client) => {
        // Senha aleatoria: esta conta so entra pelo Google ate o admin definir outra
        const novo = await client.query(`INSERT INTO usuarios (nome_usuario, email, senha_hash, pago)
             VALUES ($1, $2, $3, FALSE)
             RETURNING id`, [base, email.toLowerCase(), (0, crypto_2.sha256)(crypto_1.default.randomBytes(32).toString('hex'))]);
        await client.query(`INSERT INTO usuario_perfil (usuario_id, perfil_id, data_validade, ativo)
             SELECT $1, id, NOW(), TRUE FROM perfis_acesso WHERE nome = 'Premium'`, [novo.rows[0].id]);
        await client.query(`INSERT INTO logs_sistema (usuario_id, acao, descricao, ip)
             VALUES ($1, 'cadastro', 'Novo usuario cadastrado com Google', $2)`, [novo.rows[0].id, '0.0.0.0']);
    });
}
function iniciarGoogle(req, res) {
    const cfg = config();
    if (!cfg)
        return res.status(500).json({ status: false, message: 'Login com Google nao configurado' });
    const verifier = crypto_1.default.randomBytes(32).toString('base64url');
    const challenge = crypto_1.default.createHash('sha256').update(verifier).digest('base64url');
    const parametros = new URLSearchParams({
        provider: 'google',
        redirect_to: `${cfg.api}/login/google/callback`,
        code_challenge: challenge,
        code_challenge_method: 's256'
    });
    const intencao = req.path === '/cadastrar/google' ? '.cadastro' : '';
    res.setHeader('Set-Cookie', cookie(verifier + intencao, 600, cfg.api));
    return res.redirect(`${cfg.supabase}/auth/v1/authorize?${parametros.toString()}`);
}
async function callbackGoogle(req, res) {
    const cfg = config();
    if (!cfg)
        return res.status(500).json({ status: false, message: 'Login com Google nao configurado' });
    const falha = (codigo, mensagem) => voltar(res, cfg.front, { erro: codigo, mensagem });
    try {
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        const salvo = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w.-]+)`))?.[1];
        const [verifier, intencao] = (salvo ?? '').split('.');
        res.setHeader('Set-Cookie', cookie('', 0, cfg.api));
        if (!code || !verifier)
            return falha('GOOGLE_FALHOU', 'Nao foi possivel entrar com o Google');
        const resposta = await fetch(`${cfg.supabase}/auth/v1/token?grant_type=pkce`, {
            method: 'POST',
            headers: { apikey: cfg.chave, 'Content-Type': 'application/json' },
            body: JSON.stringify({ auth_code: code, code_verifier: verifier })
        });
        if (!resposta.ok)
            return falha('GOOGLE_FALHOU', 'Nao foi possivel entrar com o Google');
        // So vale o email confirmado pelo proprio Google
        const dados = await resposta.json();
        const google = dados.user?.identities?.find((i) => i.provider === 'google')?.identity_data;
        if (!google?.email || google.email_verified !== true) {
            return falha('GOOGLE_FALHOU', 'Email do Google nao confirmado');
        }
        const contas = await (0, connection_1.query)('SELECT email FROM usuarios WHERE LOWER(email) = LOWER($1)', [google.email]);
        if (contas.rows.length === 0 && intencao === 'cadastro') {
            await criarConta(google.email, String(google.full_name ?? google.name ?? ''));
            contas.rows.push({ email: google.email.toLowerCase() });
        }
        if (contas.rows.length !== 1) {
            return falha('CONTA_NAO_ENCONTRADA', 'Nao existe conta com este email');
        }
        // Reaproveita o login normal (pagamento, perfil, sessao), sem pedir senha
        let corpo;
        const captura = {
            status() { return captura; },
            json(b) { corpo = b; return captura; }
        };
        await UserCadastroController_1.default.logar({
            body: { email: contas.rows[0].email },
            ip: req.ip,
            headers: req.headers,
            socket: req.socket,
            googleVerificado: true
        }, captura);
        if (!corpo?.status) {
            return falha(corpo?.codigo ?? 'LOGIN_NEGADO', corpo?.message ?? 'Login negado');
        }
        return voltar(res, cfg.front, { token: corpo.dados.token });
    }
    catch (error) {
        console.error('[loginGoogle] Erro:', error);
        return falha('ERRO_INTERNO', 'Erro ao entrar com o Google');
    }
}
//# sourceMappingURL=googleController.js.map