const fs = require('fs');
const path = require('path');
const os = require('os');

// ============================================================================
// BIOLAFA — API de Equipes & Progresso
//
// Fonte de verdade: tabela `public.biolafa_equipes` no Supabase (mesma tabela
// usada pela Estação do BioVorazes) — assim o painel do professor vê as equipes
// dos dois sites.
//
// O arquivo em tmpdir() é apenas reserva offline: no Vercel /tmp some a cada
// deploy/cold start, por isso NÃO pode ser o banco.
//
// Acesso feito pela API REST do PostgREST (sem dependência externa).
// ============================================================================

const STORE_FILE = path.join(os.tmpdir(), 'biolafa_teams_store.json');
const TABLE = 'biolafa_equipes';

// Reserva embutida: o env var (se existir no Vercel) tem prioridade.
// A chave publishable/anon é pública por natureza (também aparece no
// SESIGERAL e no BioVorazes) — não é segredo.
const FALLBACK_SUPABASE_URL = 'https://jjmjjlvpaxafxpebvrwb.supabase.co';
const FALLBACK_SUPABASE_KEY =
  'sb_publishable_B5LuMRBbudUuwdEkgH5Vkw_BOqHt6re';

const SUPABASE_URL = String(
  process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    FALLBACK_SUPABASE_URL
).replace(/\/+$/, '');
const SUPABASE_KEY = String(
  process.env.SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    FALLBACK_SUPABASE_KEY
);

function dbEnabled() {
  return SUPABASE_URL.startsWith('http') && SUPABASE_KEY.length > 0;
}

// Cache local (fallback offline)
let teamsStore = {};
try {
  if (fs.existsSync(STORE_FILE)) {
    teamsStore = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  }
} catch (e) {
  teamsStore = {};
}

function saveStore() {
  try {
    fs.writeFileSync(STORE_FILE, JSON.stringify(teamsStore, null, 2), 'utf8');
  } catch (e) {
    console.error('Erro ao persistir store:', e);
  }
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
}

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return res.end(JSON.stringify(data));
}

// ---------------------------------------------------------------------------
// Supabase REST (PostgREST)
// ---------------------------------------------------------------------------
async function db(pathname, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathname}`, {
    method: options.method || 'GET',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`Supabase ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }

  const contentType = res.headers.get('content-type') || '';
  return contentType.includes('application/json') ? res.json() : null;
}

// Linha do banco -> formato que o front-end do painel do professor entende
function rowToTeam(row) {
  const lastActive = row.last_active ? new Date(row.last_active).getTime() : 0;
  const updatedAt = row.atualizado_em ? new Date(row.atualizado_em).getTime() : 0;

  return {
    id: row.id,
    name: row.nome || 'Equipe Sem Nome',
    turma: row.turma || '',
    avatar: row.avatar || '🔬',
    members: Array.isArray(row.integrantes) ? row.integrantes : [],
    pin: row.pin || '',
    challengeId: row.challenge_id || 'desafio-1',
    currentPhase: typeof row.fase_atual === 'number' ? row.fase_atual : 0,
    currentPhaseName: row.fase_nome || '',
    progress: typeof row.progresso === 'number' ? row.progresso : 0,
    answeredCount: typeof row.respondidas === 'number' ? row.respondidas : 0,
    totalQuestions: typeof row.total_questoes === 'number' ? row.total_questoes : 0,
    snapshotsCount:
      typeof row.snapshots_count === 'number'
        ? row.snapshots_count
        : (Array.isArray(row.snapshots) ? row.snapshots.length : 0),
    snapshots: Array.isArray(row.snapshots) ? row.snapshots : [],
    answers: row.respostas && typeof row.respostas === 'object' ? row.respostas : {},
    evidenceMatrix:
      row.matriz_evidencias && typeof row.matriz_evidencias === 'object'
        ? row.matriz_evidencias
        : {},
    selfAssessment:
      row.autoavaliacao && typeof row.autoavaliacao === 'object' ? row.autoavaliacao : {},
    lastActive,
    serverUpdatedAt: updatedAt
  };
}

async function fetchRow(teamId) {
  if (!dbEnabled()) return null;
  try {
    const rows = await db(`${TABLE}?select=*&id=eq.${encodeURIComponent(teamId)}&limit=1`);
    return Array.isArray(rows) && rows[0] ? rowToTeam(rows[0]) : null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
module.exports = async (req, res) => {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 200;
    return res.end();
  }

  // Recarrega do arquivo em cada invocação serverless
  try {
    if (fs.existsSync(STORE_FILE)) {
      teamsStore = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    }
  } catch (e) {}

  const url = req.url || '';
  const isDelete = req.method === 'DELETE' || url.includes('/delete');

  // ------------------------------- GET ------------------------------------
  if (req.method === 'GET') {
    let storage = 'local';

    if (dbEnabled()) {
      try {
        const rows = await db(`${TABLE}?select=*&order=atualizado_em.desc`);
        if (Array.isArray(rows)) {
          storage = 'supabase';
          // O banco é a fonte de verdade: reconstruímos a lista a partir dele
          // (mesclar manteria "fantasmas" de equipes excluídas em outro site).
          const fresh = {};
          rows.forEach((row) => {
            const team = rowToTeam(row);
            if (team && team.id) fresh[team.id] = team;
          });
          teamsStore = fresh;
          saveStore();
        }
      } catch (e) {
        console.warn(
          `[biolafa] Falha ao ler ${TABLE} (rode supabase/biolafa_equipes.sql no SQL Editor):`,
          e.message
        );
      }
    }

    const teamList = Object.values(teamsStore);
    return send(res, 200, {
      success: true,
      storage,
      timestamp: Date.now(),
      total: teamList.length,
      teams: teamList
    });
  }

  // ------------------------------- POST -----------------------------------
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });

    await new Promise((resolve) => req.on('end', resolve));

    try {
      const payload = JSON.parse(body || '{}');

      // ---- Excluir uma equipe ----
      if (isDelete || payload.action === 'delete') {
        const teamId = payload.teamId || (payload.team && payload.team.id);
        if (teamId) {
          delete teamsStore[teamId];
          saveStore();
          if (dbEnabled()) {
            try {
              await db(`${TABLE}?id=eq.${encodeURIComponent(teamId)}`, { method: 'DELETE' });
            } catch (e) {
              console.warn('[biolafa] Erro ao excluir equipe:', e.message);
            }
          }
        }
        return send(res, 200, { success: true, deleted: teamId });
      }

      // ---- Resetar todas as equipes ----
      if (payload.action === 'reset_all') {
        teamsStore = {};
        saveStore();
        if (dbEnabled()) {
          try {
            await db(`${TABLE}?id=not.is.null`, { method: 'DELETE' });
          } catch (e) {
            console.warn('[biolafa] Erro ao resetar equipes:', e.message);
          }
        }
        return send(res, 200, { success: true, reset: true });
      }

      // ---- Salvar / atualizar uma equipe ----
      const team = payload.team;
      if (!team || !team.id) {
        return send(res, 400, { error: 'Equipe inválida ou ausente de ID.' });
      }

      const now = Date.now();
      const existing = teamsStore[team.id] || (await fetchRow(team.id)) || {};

      const updatedTeam = {
        id: team.id,
        name: team.name || existing.name || 'Equipe Sem Nome',
        turma: team.turma || existing.turma || '',
        avatar: team.avatar || existing.avatar || '🔬',
        members: Array.isArray(team.members) ? team.members : existing.members || [],
        pin: typeof team.pin !== 'undefined' ? team.pin : existing.pin || '',
        challengeId: payload.challengeId || existing.challengeId || 'desafio-1',
        currentPhase:
          typeof payload.currentPhase === 'number'
            ? payload.currentPhase
            : existing.currentPhase || 0,
        currentPhaseName: payload.currentPhaseName || existing.currentPhaseName || '',
        progress:
          typeof payload.progress === 'number' ? payload.progress : existing.progress || 0,
        answeredCount:
          typeof payload.answeredCount === 'number'
            ? payload.answeredCount
            : existing.answeredCount || 0,
        totalQuestions:
          typeof payload.totalQuestions === 'number'
            ? payload.totalQuestions
            : existing.totalQuestions || 0,
        snapshotsCount: Array.isArray(payload.snapshots)
          ? payload.snapshots.length
          : typeof payload.snapshotsCount === 'number'
          ? payload.snapshotsCount
          : existing.snapshotsCount || 0,
        snapshots: Array.isArray(payload.snapshots)
          ? payload.snapshots.slice(-10)
          : existing.snapshots || [],
        answers: payload.answers || existing.answers || {},
        evidenceMatrix: payload.evidenceMatrix || existing.evidenceMatrix || {},
        selfAssessment: payload.selfAssessment || existing.selfAssessment || {},
        lastActive: now,
        serverUpdatedAt: now
      };

      // Reserva offline sempre é atualizada
      teamsStore[team.id] = updatedTeam;
      saveStore();

      // Persistência real no Supabase
      let storage = 'local';
      if (dbEnabled()) {
        try {
          await db(TABLE, {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: {
              id: updatedTeam.id,
              nome: updatedTeam.name,
              turma: updatedTeam.turma || '',
              avatar: updatedTeam.avatar || '🔬',
              integrantes: updatedTeam.members || [],
              pin: updatedTeam.pin || '',
              challenge_id: updatedTeam.challengeId || 'desafio-1',
              fase_atual: updatedTeam.currentPhase || 0,
              fase_nome: updatedTeam.currentPhaseName || '',
              progresso: updatedTeam.progress || 0,
              respondidas: updatedTeam.answeredCount || 0,
              total_questoes: updatedTeam.totalQuestions || 0,
              snapshots_count: updatedTeam.snapshotsCount || 0,
              snapshots: updatedTeam.snapshots || [],
              respostas: updatedTeam.answers || {},
              matriz_evidencias: updatedTeam.evidenceMatrix || {},
              autoavaliacao: updatedTeam.selfAssessment || {},
              last_active: new Date(now).toISOString(),
              atualizado_em: new Date(now).toISOString()
            }
          });
          storage = 'supabase';
        } catch (e) {
          console.warn(
            `[biolafa] Falha ao gravar em ${TABLE} (rode supabase/biolafa_equipes.sql no SQL Editor):`,
            e.message
          );
        }
      }

      return send(res, 200, {
        success: true,
        storage,
        teamId: updatedTeam.id,
        totalTeams: Object.keys(teamsStore).length,
        timestamp: now
      });
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  }

  res.statusCode = 405;
  res.end('Method Not Allowed');
};
