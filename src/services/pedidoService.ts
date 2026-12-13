import { query, transaction } from '../database/connection';
import { PoolClient } from 'pg';

const VALOR_MENSAL_VIP = 25;

export const STATUS_PEDIDO = ['pendente', 'pagamento_enviado', 'pago', 'login_enviado', 'cancelado'] as const;
export type StatusPedido = (typeof STATUS_PEDIDO)[number];

const RE_USUARIO = /^[a-z0-9._-]{3,20}$/;
const RE_EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

export interface PedidoValido {
    usuario: string;
    email: string;
    origem: 'site' | 'app';
}

// Lista de caracteres permitidos (nada de aspas, ponto e virgula, espacos...). Devolve null se invalido.
export const validarPedido = (body: any): PedidoValido | null => {
    const usuario = typeof body?.usuario === 'string' ? body.usuario.trim().toLowerCase() : '';
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const origem = body?.origem === 'app' ? 'app' : 'site';
    if (!RE_USUARIO.test(usuario)) return null;
    if (email.length > 120 || !RE_EMAIL.test(email)) return null;
    return { usuario, email, origem };
};

// Sempre parametrizado ($1, $2...): o texto digitado nunca vira parte do SQL.
export const criarPedido = async (p: PedidoValido, ip: string): Promise<'CRIADO' | 'DUPLICADO'> => {
    const r = await query(
        `INSERT INTO pedidos (usuario, email, origem, ip)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [p.usuario, p.email, p.origem, ip.slice(0, 64)]
    );
    return (r.rowCount ?? 0) > 0 ? 'CRIADO' : 'DUPLICADO';
};

export const listarPedidos = async (status: string | null, limite: number, pagina: number) => {
    const filtro = status && (STATUS_PEDIDO as readonly string[]).includes(status) ? status : null;
    const lim = Math.min(Math.max(Number(limite) || 50, 1), 200);
    const off = (Math.max(Number(pagina) || 1, 1) - 1) * lim;
    const total = await query<{ total: string }>(
        `SELECT COUNT(*) AS total FROM pedidos WHERE ($1::text IS NULL OR status = $1)`,
        [filtro]
    );
    const itens = await query(
        `SELECT id, usuario, email, plano, valor, periodo, origem, status, criado_em, atualizado_em
           FROM pedidos
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY criado_em DESC
          LIMIT $2 OFFSET $3`,
        [filtro, lim, off]
    );
    return { total: Number(total.rows[0]?.total ?? 0), pagina: Math.floor(off / lim) + 1, limite: lim, itens: itens.rows };
};

export const atualizarStatusPedido = async (id: number, status: string) => {
    if (!(STATUS_PEDIDO as readonly string[]).includes(status)) return null;

    return await transaction(async (client: PoolClient) => {
        const r = await client.query(
            `UPDATE pedidos SET status = $1, atualizado_em = NOW() WHERE id = $2 RETURNING id, email, status`,
            [status, id]
        );
        const pedido = r.rows[0];
        if (!pedido) return null;

        // Ao marcar pedido como pago ou login_enviado, sincroniza automaticamente
        // a conta do usuario, pagamentos e comprovantes pendentes com o mesmo e-mail.
        if (status === 'pago' || status === 'login_enviado') {
            const uRes = await client.query(
                `SELECT id, nome_usuario, email, pago FROM usuarios WHERE LOWER(email) = LOWER($1) LIMIT 1 FOR UPDATE`,
                [pedido.email]
            );

            if (uRes.rows.length > 0) {
                const u = uRes.rows[0];
                const jaPago = Boolean(u.pago);

                await client.query(`UPDATE usuarios SET pago = TRUE WHERE id = $1`, [u.id]);

                // Garante perfil ativo com pelo menos 30 dias de validade caso esteja vencido ou nulo
                await client.query(
                    `UPDATE usuario_perfil
                     SET data_validade = CASE
                         WHEN data_validade IS NULL OR data_validade < NOW() THEN NOW() + INTERVAL '30 days'
                         ELSE data_validade
                     END,
                     ativo = TRUE
                     WHERE usuario_id = $1`,
                    [u.id]
                );

                if (!jaPago) {
                    await client.query(
                        `INSERT INTO pagamentos (usuario_id, usuario_nome, usuario_email, preco, tipo, dias)
                         VALUES ($1, $2, $3, $4, 'pago', 30)`,
                        [u.id, u.nome_usuario, u.email, VALOR_MENSAL_VIP]
                    );
                }

                await client.query(
                    `UPDATE comprovantes
                     SET status = 'confirmado',
                         usuario_id = COALESCE(usuario_id, $1),
                         data_analise = COALESCE(data_analise, NOW())
                     WHERE status = 'pendente'
                       AND (usuario_id = $1 OR LOWER(email) = LOWER($2))`,
                    [u.id, u.email]
                );
            } else {
                await client.query(
                    `UPDATE comprovantes
                     SET status = 'confirmado',
                         data_analise = COALESCE(data_analise, NOW())
                     WHERE status = 'pendente'
                       AND LOWER(email) = LOWER($1)`,
                    [pedido.email]
                );
            }
        }

        return { id: pedido.id, status: pedido.status };
    });
};

export const excluirPedido = async (id: number): Promise<boolean> => {
    const r = await query(`DELETE FROM pedidos WHERE id = $1`, [id]);
    return (r.rowCount ?? 0) > 0;
};
