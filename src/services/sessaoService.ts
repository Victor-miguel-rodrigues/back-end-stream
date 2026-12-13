import { query } from '../database/connection';

export async function limparSessoesInativas(): Promise<number> {
    try {
        // Desativa apenas sessoes que realmente expiraram (30 dias),
        // mantendo sessoes do app Android ativas mesmo apos fechar/reiniciar o aparelho.
        const result = await query(
            `UPDATE sessoes
             SET ativo = FALSE
             WHERE ativo = TRUE
               AND data_expiracao < NOW()
             RETURNING id, usuario_id`
        );

        if (result.rowCount && result.rowCount > 0) {
            console.log(`[SessaoService] ${result.rowCount} sessoes inativas desativadas`);

            for (const row of result.rows) {
                await query(
                    `INSERT INTO logs_sistema (usuario_id, acao, descricao)
                     VALUES ($1, $2, $3)`,
                    [row.usuario_id, 'logout_inatividade', 'Sessao encerrada por inatividade']
                );
            }
        }

        return result.rowCount ?? 0;
    } catch (error) {
        console.error('[SessaoService] Erro ao limpar sessoes:', error);
        return 0;
    }
}