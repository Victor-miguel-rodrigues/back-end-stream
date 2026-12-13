import { Request, Response } from 'express';
import { PoolClient } from 'pg';
import { query, transaction } from '../database/connection';
import { sha256, gerarToken, compararSenha } from '../utils/crypto';
import { disableOfCodLogin } from '../services/codigoLoginService';

export class UserCadastroController {
    listar(_req: any, res: any) {
        return res.json({ mensage: 'Funcionando direitinho', status: true, dados: [] });
    }

    // ============================================
    // CADASTRAR USUARIO
    // ============================================
    async receber(req: Request, res: Response) {
        try {
            const { nome_usuario, email, senha, perfil, pago } = req.body;

            if (!nome_usuario || !email) {
                return res.status(400).json({ status: false, message: 'Nome e email sao obrigatorios' });
            }

            const emailLimpo = String(email).trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLimpo)) {
                return res.status(400).json({ status: false, message: 'Email invalido' });
            }

            if (senha && String(senha).length < 6) {
                return res.status(400).json({ status: false, message: 'Senha deve ter pelo menos 6 caracteres' });
            }

            const existeResult = await query('SELECT id FROM usuarios WHERE LOWER(email) = LOWER($1)', [emailLimpo]);
            if (existeResult.rows.length > 0) {
                return res.status(409).json({ status: false, message: 'Email ja cadastrado' });
            }

            // Login e feito via Google: se nenhuma senha for informada, gera uma senha aleatoria interna
            const senhaHash = sha256(senha && String(senha).trim() !== '' ? String(senha) : gerarToken());
            const perfilNome = perfil === 'VIP' || !perfil ? 'Premium' : String(perfil);

            const resultado = await transaction(async (client: PoolClient) => {
                const insertResult = await client.query(
                    `INSERT INTO usuarios (nome_usuario, email, senha_hash, pago)
                     VALUES ($1, $2, $3, $4)
                     RETURNING id, nome_usuario, email, data_cadastro`,
                    [nome_usuario.trim(), emailLimpo, senhaHash, pago || false]
                );

                const perfilResult = await client.query(
                    'SELECT id FROM perfis_acesso WHERE nome = $1',
                    [perfilNome]
                );
                if (perfilResult.rows.length > 0) {
                    await client.query(
                        `INSERT INTO usuario_perfil (usuario_id, perfil_id, data_validade, ativo)
                         VALUES ($1, $2, NOW() + INTERVAL '30 days', true)`,
                        [insertResult.rows[0].id, perfilResult.rows[0].id]
                    );
                }

                // Vincula comprovantes enviados anteriormente com este mesmo e-mail
                await client.query(
                    `UPDATE comprovantes SET usuario_id = $1 WHERE LOWER(email) = LOWER($2) AND usuario_id IS NULL`,
                    [insertResult.rows[0].id, emailLimpo]
                );

                await client.query(
                    `INSERT INTO logs_sistema (usuario_id, acao, descricao, ip)
                     VALUES ($1, $2, $3, $4)`,
                    [insertResult.rows[0].id, 'cadastro', 'Novo usuario cadastrado', req.ip ?? '0.0.0.0']
                );

                return insertResult.rows[0];
            });

            return res.status(201).json({
                status: true,
                message: 'Usuario cadastrado com sucesso',
                dados: {
                    id: resultado.id,
                    nome_usuario: resultado.nome_usuario,
                    email: resultado.email,
                    data_cadastro: resultado.data_cadastro
                }
            });

        } catch (error) {
            console.error('[cadastrar] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao cadastrar usuario' });
        }
    }

    // ============================================
    // LOGIN
    // ============================================
    async logar(req: Request, res: Response) {
        try {
            const { email, senha } = req.body;
            const ip = req.ip ?? req.socket?.remoteAddress ?? '0.0.0.0';
            const userAgent = req.headers['user-agent'] ?? '';

            // Marcado somente pelo googleController (nao vem do corpo da requisicao)
            const viaGoogle = (req as any).googleVerificado === true;

            if (!email || (!senha && !viaGoogle)) {
                return res.status(400).json({ status: false, message: 'Email e senha sao obrigatorios' });
            }

            // 1. Buscar usuario
            const resultado = await query(
                `SELECT id, nome_usuario, email, senha_hash, ativo, pago
                 FROM usuarios
                 WHERE email = $1`,
                [email.trim()]
            );

            if (resultado.rows.length === 0) {
                return res.status(401).json({ status: false, message: 'Email ou senha invalidos' });
            }

            const usuario = resultado.rows[0];

            if (!usuario.ativo) {
                return res.status(403).json({ status: false, message: 'Usuario desativado' });
            }

            // 2. Verificar pagamento
            if (!usuario.pago) {
                await query(
                    `INSERT INTO logs_sistema (usuario_id, acao, descricao, ip)
                     VALUES ($1, $2, $3, $4)`,
                    [usuario.id, 'login_bloqueado', 'Tentativa de login com pagamento pendente', ip]
                );
                return res.status(402).json({
                    status: false,
                    message: 'Acesso bloqueado! Pagamento pendente.',
                    codigo: 'PAGAMENTO_PENDENTE',
                    acao: 'Entre em contato com o suporte para regularizar seu pagamento.'
                });
            }

            // 3. Verificar senha
            if (!viaGoogle && !compararSenha(senha, usuario.senha_hash)) {
                await query(
                    `INSERT INTO logs_sistema (usuario_id, acao, descricao, ip)
                     VALUES ($1, $2, $3, $4)`,
                    [usuario.id, 'login_falha', 'Tentativa de login com senha incorreta', ip]
                );
                return res.status(401).json({ status: false, message: 'Email ou senha invalidos' });
            }

            // 4. Buscar perfil valido
            const perfilResult = await query(
                `SELECT up.perfil_id, p.nome, up.data_validade
                 FROM usuario_perfil up
                 JOIN perfis_acesso p ON up.perfil_id = p.id
                 WHERE up.usuario_id = $1
                   AND up.ativo = TRUE
                   AND (up.data_validade IS NULL OR up.data_validade > NOW())
                 ORDER BY up.data_validade NULLS LAST, up.data_inicio DESC
                 LIMIT 1`,
                [usuario.id]
            );

            if (perfilResult.rows.length === 0) {
                const expiradoResult = await query(
                    `SELECT up.data_validade, p.nome
                     FROM usuario_perfil up
                     JOIN perfis_acesso p ON up.perfil_id = p.id
                     WHERE up.usuario_id = $1 AND up.ativo = TRUE
                     ORDER BY up.data_inicio DESC
                     LIMIT 1`,
                    [usuario.id]
                );

                if (expiradoResult.rows.length > 0) {
                    const expirado = expiradoResult.rows[0];
                    await query(
                        `INSERT INTO logs_sistema (usuario_id, acao, descricao, ip)
                         VALUES ($1, $2, $3, $4)`,
                        [usuario.id, 'login_perfil_expirado', `Perfil expirado em ${expirado.data_validade}`, ip]
                    );
                    return res.status(403).json({
                        status: false,
                        message: 'Seu acesso expirou. Renove para continuar.',
                        codigo: 'PERFIL_EXPIRADO',
                        expirou_em: expirado.data_validade
                    });
                }

                return res.status(403).json({ status: false, message: 'Usuario sem perfil ativo' });
            }

            const perfil = perfilResult.rows[0];
            const dataValidade = perfil.data_validade ?? null;

            // 5. Verificar se e Premium
            if (perfil.nome !== 'Premium' && perfil.nome !== 'Empresarial') {
                return res.status(403).json({
                    status: false,
                    message: 'Apenas usuarios Premium podem acessar o sistema'
                });
            }

            // 6. Gerar token e criar sessao (o login novo derruba o anterior)
            const token = gerarToken();
            const expiracao = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

            await transaction(async (client: PoolClient) => {
                // Trava o usuario para dois logins ao mesmo tempo nao criarem duas sessoes
                await client.query('SELECT id FROM usuarios WHERE id = $1 FOR UPDATE', [usuario.id]);

                // 1 conta = 1 sessao: encerra as anteriores e desativa o codigo de login
                await client.query(
                    'UPDATE sessoes SET ativo = FALSE WHERE usuario_id = $1 AND ativo = TRUE',
                    [usuario.id]
                );
                await client.query(
                    `UPDATE historico_login
                     SET data_logout = NOW(),
                         duracao_minutos = EXTRACT(EPOCH FROM (NOW() - data_login)) / 60
                     WHERE id IN (
                         SELECT id FROM historico_login
                         WHERE usuario_id = $1 AND data_logout IS NULL
                         ORDER BY data_login DESC
                         LIMIT 1
                     )`,
                    [usuario.id]
                );
                await disableOfCodLogin(usuario.id, client);

                await client.query(
                    `INSERT INTO sessoes (usuario_id, perfil_id, token, data_expiracao, ip, user_agent)
                     VALUES ($1, $2, $3, $4, $5, $6)`,
                    [usuario.id, perfil.perfil_id, token, expiracao, ip, userAgent]
                );
                await client.query(
                    `INSERT INTO historico_login (usuario_id, perfil_id, ip, user_agent)
                     VALUES ($1, $2, $3, $4)`,
                    [usuario.id, perfil.perfil_id, ip, userAgent]
                );
                await client.query(
                    'UPDATE usuarios SET ultimo_login = NOW() WHERE id = $1',
                    [usuario.id]
                );
                await client.query(
                    `INSERT INTO logs_sistema (usuario_id, perfil_id, acao, descricao, ip)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [usuario.id, perfil.perfil_id, 'login', 'Login realizado com sucesso', ip]
                );
            });

            return res.status(200).json({
                status: true,
                message: 'Login realizado com sucesso',
                dados: {
                    usuario: {
                        id: usuario.id,
                        nome: usuario.nome_usuario,
                        email: usuario.email
                    },
                    perfil: perfil.nome,
                    token,
                    expira_em: '30 dias',
                    data_validade: dataValidade
                }
            });

        } catch (error) {
            console.error('[logar] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro interno do servidor' });
        }
    }

    // ============================================
    // LOGOUT
    // ============================================
    async logout(req: Request, res: Response) {
        try {
            const token = req.headers.authorization?.split(' ')[1] || req.body.token;

            if (!token) {
                return res.status(400).json({ status: false, message: 'Token nao fornecido' });
            }

            const sessaoResult = await query(
                `SELECT usuario_id, perfil_id, ip, data_criacao
                 FROM sessoes
                 WHERE token = $1 AND ativo = TRUE`,
                [token]
            );

            if (sessaoResult.rows.length === 0) {
                return res.status(404).json({ status: false, message: 'Sessao nao encontrada' });
            }

            const sessao = sessaoResult.rows[0];

            await transaction(async (client: PoolClient) => {
                await client.query('UPDATE sessoes SET ativo = FALSE WHERE token = $1', [token]);
                await disableOfCodLogin(sessao.usuario_id, client);
                await client.query(
                    `UPDATE historico_login
                     SET data_logout = NOW(),
                         duracao_minutos = EXTRACT(EPOCH FROM (NOW() - data_login)) / 60
                     WHERE usuario_id = $1
                       AND perfil_id = $2
                       AND data_logout IS NULL`,
                    [sessao.usuario_id, sessao.perfil_id]
                );
                await client.query(
                    `INSERT INTO logs_sistema (usuario_id, perfil_id, acao, descricao, ip)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [sessao.usuario_id, sessao.perfil_id, 'logout', 'Logout realizado', sessao.ip]
                );
            });

            return res.json({ status: true, message: 'Logout realizado com sucesso' });

        } catch (error) {
            console.error('[logout] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao fazer logout' });
        }
    }

    // ============================================
    // VERIFICAR PAGAMENTO
    // ============================================
    async checkPagamento(req: Request, res: Response) {
        try {
            const { email } = req.query;

            if (!email) {
                return res.status(400).json({ status: false, message: 'Email e obrigatorio' });
            }

            const result = await query('SELECT pago FROM usuarios WHERE email = $1', [email]);

            if (result.rows.length === 0) {
                return res.status(404).json({ status: false, message: 'Usuario nao encontrado' });
            }

            return res.json({ status: true, pago: result.rows[0].pago || false });

        } catch (error) {
            console.error('[checkPagamento] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao verificar pagamento' });
        }
    }

    // ============================================
    // VALIDAR TOKEN
    // ============================================
    async validarToken(req: Request, res: Response) {
        try {
            const token = req.headers.authorization?.split(' ')[1] || req.body.token || req.query.token;

            if (!token) {
                return res.status(400).json({ status: false, message: 'Token nao fornecido' });
            }

            const result = await query(
                `SELECT
                    s.*,
                    u.nome_usuario,
                    u.email,
                    u.ativo AS usuario_ativo,
                    p.nome AS perfil_nome,
                    up.data_validade AS perfil_validade
                 FROM sessoes s
                 JOIN usuarios u ON s.usuario_id = u.id
                 LEFT JOIN perfis_acesso p ON s.perfil_id = p.id
                 LEFT JOIN usuario_perfil up
                    ON up.usuario_id = s.usuario_id
                   AND up.perfil_id = s.perfil_id
                 WHERE s.token = $1
                   AND s.ativo = TRUE
                   AND s.data_expiracao > NOW()
                   AND u.ativo = TRUE
                   AND (up.data_validade IS NULL OR up.data_validade > NOW())`,
                [token]
            );

            if (result.rows.length === 0) {
                const existeToken = await query(
                    `SELECT s.id, up.data_validade
                     FROM sessoes s
                     LEFT JOIN usuario_perfil up
                        ON up.usuario_id = s.usuario_id
                       AND up.perfil_id = s.perfil_id
                     WHERE s.token = $1 AND s.ativo = TRUE`,
                    [token]
                );

                if (existeToken.rows.length > 0 && existeToken.rows[0].data_validade) {
                    const val = existeToken.rows[0].data_validade;
                    if (new Date(val) <= new Date()) {
                        return res.status(401).json({
                            status: false,
                            valido: false,
                            codigo: 'PERFIL_EXPIRADO',
                            message: 'Seu acesso expirou. Renove para continuar.',
                            expirou_em: val
                        });
                    }
                }

                return res.status(401).json({ status: false, valido: false, message: 'Token inválido ou expirado' });
            }

            const sessao = result.rows[0];

            return res.json({
                status: true,
                valido: true,
                dados: {
                    usuario: {
                        id: sessao.usuario_id,
                        nome: sessao.nome_usuario,
                        email: sessao.email,
                        perfil: sessao.perfil_nome ?? 'Sem perfil'
                    },
                    expira_em: sessao.data_expiracao,
                    perfil_validade: sessao.perfil_validade
                }
            });

        } catch (error) {
            console.error('[validarToken] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao validar token' });
        }
    }

    // ============================================
    // LISTAR FAVORITOS
    // ============================================
    async listarFavoritos(req: Request, res: Response) {
        try {
            const usuarioId = (req as any).usuario?.id;

            if (!usuarioId) {
                return res.status(401).json({ status: false, message: 'Usuario nao autenticado' });
            }

            const result = await query(
                `SELECT item_id, item_nome, item_tipo, data_adicao
                 FROM favoritos_usuarios
                 WHERE usuario_id = $1
                 ORDER BY data_adicao DESC`,
                [usuarioId]
            );

            return res.json({ status: true, dados: result.rows });

        } catch (error) {
            console.error('[listarFavoritos] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao listar favoritos' });
        }
    }

    // ============================================
    // ADICIONAR FAVORITO
    // ============================================
    async adicionarFavorito(req: Request, res: Response) {
        try {
            const usuarioId = (req as any).usuario?.id;
            const { item_id, item_nome, item_tipo } = req.body;

            if (!usuarioId) {
                return res.status(401).json({ status: false, message: 'Usuario nao autenticado' });
            }

            if (!item_id || !item_nome || !item_tipo) {
                return res.status(400).json({ status: false, message: 'item_id, item_nome e item_tipo sao obrigatorios' });
            }

            const existente = await query(
                'SELECT id FROM favoritos_usuarios WHERE usuario_id = $1 AND item_id = $2',
                [usuarioId, item_id]
            );

            if (existente.rows.length > 0) {
                return res.status(409).json({ status: false, message: 'Item ja esta nos favoritos' });
            }

            const result = await query(
                `INSERT INTO favoritos_usuarios (usuario_id, item_id, item_nome, item_tipo)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, item_id, item_nome, item_tipo, data_adicao`,
                [usuarioId, item_id, item_nome, item_tipo]
            );

            return res.status(201).json({ status: true, message: 'Favorito adicionado com sucesso', dados: result.rows[0] });

        } catch (error) {
            console.error('[adicionarFavorito] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao adicionar favorito' });
        }
    }

    // ============================================
    // REMOVER FAVORITO
    // ============================================
    async removerFavorito(req: Request, res: Response) {
        try {
            const usuarioId = (req as any).usuario?.id;
            const { item_id } = req.params;

            if (!usuarioId) {
                return res.status(401).json({ status: false, message: 'Usuario nao autenticado' });
            }

            const result = await query(
                'DELETE FROM favoritos_usuarios WHERE usuario_id = $1 AND item_id = $2 RETURNING id',
                [usuarioId, item_id]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({ status: false, message: 'Favorito nao encontrado' });
            }

            return res.json({ status: true, message: 'Favorito removido com sucesso' });

        } catch (error) {
            console.error('[removerFavorito] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro ao remover favorito' });
        }
    }

    // ============================================
    // HEARTBEAT
    // ============================================
    async heartbeat(req: Request, res: Response) {
        try {
            const token = req.headers.authorization?.split(' ')[1] || req.body.token;
            const { reproduzindo } = req.body;

            if (!token) {
                return res.status(400).json({ status: false, message: 'Token nao fornecido' });
            }

            const result = await query(
                `UPDATE sessoes
                 SET ultima_atividade = NOW(),
                     reproduzindo = COALESCE($2, reproduzindo)
                 WHERE token = $1
                   AND ativo = TRUE
                   AND data_expiracao > NOW()
                 RETURNING id, ultima_atividade, reproduzindo`,
                [token, reproduzindo ?? null]
            );

            if (result.rows.length === 0) {
                return res.status(401).json({ status: false, codigo: 'SESSAO_INVALIDA', message: 'Sessão inválida ou expirada' });
            }

            return res.json({ status: true, dados: result.rows[0] });

        } catch (error) {
            console.error('[heartbeat] Erro:', error);
            return res.status(500).json({ status: false, message: 'Erro interno' });
        }
    }
}

export default new UserCadastroController();