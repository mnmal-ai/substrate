/**
 * PgEmbeddingsStore — PostgreSQL+pgvector implementation of `EmbeddingsStore`.
 *
 * One table (`embeddings`) keyed by (rowNamespace, rowType, rowId). The
 * model identifier is stored with the vector; knnSearch filters on it after
 * the vector scan. A row with no embeddable text keeps a marker entry (model
 * `UNINDEXABLE_MODEL`, NULL vector) that every read excludes.
 *
 * Vectors cross the wire as pgvector text literals (`[v1,...,vN]`), bound as
 * parameters and cast in SQL.
 *
 * The read path sets `hnsw.iterative_scan = 'strict_order'` and
 * `hnsw.ef_search` with SET LOCAL inside a transaction. Without iterative
 * scan, a WHERE on namespace/type makes the planner fall back to seqscan +
 * sort and bypass the HNSW index; model stays out of the WHERE for the same
 * reason.
 */

import {
  guardedRefRead,
  type PgHandle,
  txScopeIdFor,
  typeTableRef
} from '@mnmal-ai/substrate-dataset-pg';
import type { Sql } from 'postgres';
import type { Candidate, CandidateSelector } from './candidate-selection.js';
import type {
  EmbeddingsStore,
  EmbeddingsStoreDeleteInput,
  EmbeddingsStoreFetchResult,
  EmbeddingsStoreKnnInput,
  EmbeddingsStoreKnnResult,
  EmbeddingsStoreMarkInput,
  EmbeddingsStoreUpsertInput,
  SalienceTarget
} from './embeddings-store.js';
import { UNINDEXABLE_MODEL } from './embeddings-store.js';
import {
  HIT_BODY_SQL,
  purgeTypeTableOrphans,
  ROW_BODY_SQL,
  rowFilterSql,
  rowsFrom,
  scopedRefs
} from './pg-row-filter.js';
import { parseVectorText, vectorLiteral } from './pg-vector-text.js';

export interface PgEmbeddingsStoreOptions {
  sql: Sql;
}

const DEFAULT_HNSW_EF_SEARCH = 200;
/** Chunk hits fetched per requested row, since one row's chunks can be the k nearest. */
const CHUNK_OVERFETCH = 4;
/** Row-vector hits fetched per requested row on an unfiltered search, so deleted rows dropped after leave k. */
const DELETED_HEADROOM = 2;

function clampK(k: number): number {
  if (!Number.isFinite(k) || k < 1) return 1;
  if (k > 100) return 100;
  return Math.floor(k);
}

export class PgEmbeddingsStore implements EmbeddingsStore {
  readonly #sql: PgHandle;
  readonly txScopeId: string;

  constructor(opts: PgEmbeddingsStoreOptions) {
    this.#sql = opts.sql;
    this.txScopeId = txScopeIdFor(opts.sql);
  }

  async upsert(input: EmbeddingsStoreUpsertInput): Promise<void> {
    try {
      await this.#write(
        input,
        vectorLiteral(input.vector),
        input.model,
        (input.chunks ?? []).map(vectorLiteral)
      );
    } catch (err) {
      // pgvector reports a dimension mismatch as "expected N dimensions, not
      // M"; rethrow it as an embedder-vs-table disagreement. Other errors
      // propagate unchanged.
      const msg = err instanceof Error ? err.message : String(err);
      if (/expected \d+ dimensions/i.test(msg)) {
        throw new Error(
          `PgEmbeddingsStore.upsert: embedding dimension mismatch for ` +
            `${input.rowNamespace}/${input.rowType}/${input.rowId} (${input.vector.length} dims) — ${msg}. ` +
            `The embedder's output dimension disagrees with the embeddings.embedding column; ` +
            `align the embedder config with the table, or re-embed via POST /substrate/v1/embed/reindex.`
        );
      }
      throw err;
    }
  }

  async markUnindexable(input: EmbeddingsStoreMarkInput): Promise<void> {
    await this.#write(input, null, UNINDEXABLE_MODEL, []);
  }

  /**
   * Writes one entry and replaces its chunks, in one transaction; a NULL `literal` is the
   * unindexable marker. An entry the `updated_at` guard refuses leaves its chunks as they are.
   */
  async #write(
    input: EmbeddingsStoreMarkInput,
    literal: string | null,
    model: string,
    chunks: string[]
  ): Promise<void> {
    const sql = this.#sql as Sql;
    await sql.begin(async (tx) => {
      // ON CONFLICT omits salience + salience_updated_at so re-embedding a row
      // preserves its accumulated recall-attention signal.
      const applied = await tx`
      INSERT INTO embeddings (row_namespace, row_type, row_id, embedding, model, updated_at)
      VALUES (
        ${input.rowNamespace},
        ${input.rowType},
        ${input.rowId},
        ${literal}::vector,
        ${model},
        ${input.now ?? new Date()}
      )
      ON CONFLICT (row_namespace, row_type, row_id) DO UPDATE SET
        embedding  = EXCLUDED.embedding,
        model      = EXCLUDED.model,
        updated_at = EXCLUDED.updated_at
      WHERE embeddings.updated_at <= EXCLUDED.updated_at
      RETURNING 1 AS applied
    `;
      if (applied.length === 0) return;
      await tx`
        DELETE FROM embedding_chunks
        WHERE row_namespace = ${input.rowNamespace}
          AND row_type      = ${input.rowType}
          AND row_id        = ${input.rowId}
      `;
      if (chunks.length === 0) return;
      await tx`
        INSERT INTO embedding_chunks (row_namespace, row_type, row_id, chunk_no, embedding, model)
        SELECT ${input.rowNamespace}, ${input.rowType}, ${input.rowId}, (u.ord - 1)::int, u.v::vector, ${model}
        FROM unnest(${chunks}::text[]) WITH ORDINALITY AS u(v, ord)
      `;
    });
  }

  async delete(input: EmbeddingsStoreDeleteInput): Promise<void> {
    const sql = this.#sql as Sql;
    await sql`
      DELETE FROM embeddings
      WHERE row_namespace = ${input.rowNamespace}
        AND row_type      = ${input.rowType}
        AND row_id        = ${input.rowId}
    `;
  }

  async knnSearch(input: EmbeddingsStoreKnnInput): Promise<EmbeddingsStoreKnnResult[]> {
    const sql = this.#sql as Sql;
    const literal = vectorLiteral(input.vector);
    const k = clampK(input.k);
    const threshold = typeof input.threshold === 'number' ? input.threshold : 0;

    // SET LOCAL + SELECT in one transaction so the hnsw GUCs apply only here.
    const wantVector = input.returnVector === true;
    const halfLife = input.salienceHalfLifeHours;
    type KnnRow = {
      row: Record<string, unknown>;
      score: number;
      salience: number;
      /** pgvector text form, selected only when returnVector is requested. */
      embedding?: string;
    };
    // Under the type table's read guard, so a promotion meanwhile cannot drop a field or a hit.
    const rows = await guardedRefRead<KnnRow>(
      sql,
      input.namespace,
      input.type,
      (ref, guard) =>
        sql.begin<Array<KnnRow>>(async (tx) => {
          const scoped = [{ namespace: input.namespace, type: input.type, ref }];
          await tx`SET LOCAL hnsw.iterative_scan = 'strict_order'`;
          // SET LOCAL refuses bound parameters, so the value is inlined via
          // tx.unsafe. Safe: it is a module constant, not user input.
          await tx.unsafe(`SET LOCAL hnsw.ef_search = ${DEFAULT_HNSW_EF_SEARCH}`);
          // The model and row filters are applied inside the iterative scan, so
          // vectors from another model of the same dimension (mid-reindex) do not
          // crowd out the top k. The scan stops after hnsw.max_scan_tuples: a very selective filter behind more nearer
          // non-matching tuples than that can still return fewer than k rows.
          //
          //
          // A row scores by the nearer of its own vector and its best chunk: two scans merged
          // per row. The chunk scan over-fetches, since one row's chunks can fill its first k slots.
          //
          // With no row filter the scans read the vector tables alone and rows are joined only
          // for the winners: joining the type table inside the scan builds every candidate row's
          // body, which cost 4-5x the search itself. Deleted rows are dropped after, so the
          // row-vector scan takes DELETED_HEADROOM x k. A row filter must hold inside the scan, or
          // a selective one would leave fewer than k rows, so a filtered search keeps the join.
          //
          // The embedding is selected only when requested: serializing it to text
          // on every recall would tax the default path.
          const t = tx as unknown as Sql;
          const filtered = input.rowFilter !== undefined;
          const scanJoin = (a: 'e' | 'c') =>
            filtered
              ? tx`JOIN ${rowsFrom(t, scoped, true)} r
                  ON r.namespace = ${tx.unsafe(a)}.row_namespace
                 AND r.type = ${tx.unsafe(a)}.row_type
                 AND r.id = ${tx.unsafe(a)}.row_id`
              : tx``;
          const scanRows = filtered
            ? tx`AND r.deleted_at IS NULL ${rowFilterSql(t, ref, input.rowFilter)}`
            : tx``;
          return guard(
            tx,
            tx`
        WITH hits AS (
          (SELECT e.row_id, e.embedding <=> ${literal}::vector AS dist
           FROM embeddings e
           ${scanJoin('e')}
           WHERE e.row_namespace = ${input.namespace}
             AND e.row_type      = ${input.type}
             AND e.model         = ${input.model}
             AND e.embedding IS NOT NULL
             AND 1 - (e.embedding <=> ${literal}::vector) >= ${threshold}
             ${scanRows}
           ORDER BY e.embedding <=> ${literal}::vector
           LIMIT ${filtered ? k : k * DELETED_HEADROOM})
          UNION ALL
          (SELECT c.row_id, c.embedding <=> ${literal}::vector AS dist
           FROM embedding_chunks c
           ${scanJoin('c')}
           WHERE c.row_namespace = ${input.namespace}
             AND c.row_type      = ${input.type}
             AND c.model         = ${input.model}
             AND 1 - (c.embedding <=> ${literal}::vector) >= ${threshold}
             ${scanRows}
           ORDER BY c.embedding <=> ${literal}::vector
           LIMIT ${k * CHUNK_OVERFETCH})
        ),
        best AS (SELECT row_id, min(dist) AS dist FROM hits GROUP BY row_id)
        SELECT
          ${tx.unsafe(HIT_BODY_SQL)} AS row,
          1 - b.dist                 AS score,
          e.salience ${
            halfLife !== undefined && halfLife > 0
              ? tx`* exp(-ln(2) * GREATEST(0, EXTRACT(EPOCH FROM (now() - e.salience_updated_at))) / ${halfLife * 3600})`
              : tx``
          } AS salience
          ${wantVector ? tx`, e.embedding::text AS embedding` : tx``}
        FROM best b
        JOIN embeddings e
          ON e.row_namespace = ${input.namespace} AND e.row_type = ${input.type} AND e.row_id = b.row_id
        JOIN ${rowsFrom(t, scoped, true)} r
          ON r.namespace = e.row_namespace AND r.type = e.row_type AND r.id = e.row_id
        WHERE e.model = ${input.model}
          AND e.embedding IS NOT NULL
          AND r.deleted_at IS NULL
        ORDER BY b.dist, b.row_id
        LIMIT ${k}
      `
          ) as unknown as Promise<Array<KnnRow>>;
        }) as unknown as Promise<Array<KnnRow>>,
      'row'
    );

    return rows.map((r) => ({
      row: r.row,
      score: r.score,
      salience: r.salience,
      ...(wantVector && typeof r.embedding === 'string'
        ? { vector: Array.from(parseVectorText(r.embedding)) }
        : {})
    }));
  }

  async boostSalience(
    targets: ReadonlyArray<SalienceTarget>,
    halfLifeHours: number,
    bump = 1
  ): Promise<ReadonlyArray<SalienceTarget>> {
    if (targets.length === 0) return [];
    const sql = this.#sql as Sql;
    const halfLifeSeconds = halfLifeHours * 3600;
    // Rows lock in VALUES order, so every boost takes them in one fixed order
    // (plain code-unit comparison, independent of the column collation) and two
    // concurrent boosts over the same rows cannot deadlock.
    const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);
    const ordered = [...targets].sort(
      (a, b) => cmp(a.namespace, b.namespace) || cmp(a.type, b.type) || cmp(a.id, b.id)
    );
    // Decay-then-add as one set-based UPDATE driven by a VALUES join: one
    // round-trip regardless of target count. Targets without an embedding row,
    // or with only a marker, drop out of the join; RETURNING reports the ones
    // that matched.
    const applied = await sql<Array<{ ns: string; ty: string; id: string }>>`
      UPDATE embeddings AS e
      SET salience = e.salience
                    * exp(
                        -ln(2) * GREATEST(0, EXTRACT(EPOCH FROM (now() - e.salience_updated_at)))
                        / ${halfLifeSeconds}
                      )
                    + ${bump},
          salience_updated_at = now()
      FROM (VALUES ${sql(ordered.map((t) => [t.namespace, t.type, t.id]))}) AS t(ns, ty, id)
      WHERE e.row_namespace = t.ns
        AND e.row_type      = t.ty
        AND e.row_id        = t.id
        AND e.embedding IS NOT NULL
      RETURNING e.row_namespace AS ns, e.row_type AS ty, e.row_id AS id
    `;
    return applied.map((r) => ({ namespace: r.ns, type: r.ty, id: r.id }));
  }

  async fetchEmbeddings(
    ids: ReadonlyArray<{ namespace: string; type: string; id: string }>,
    model: string,
    opts: { chunks?: boolean } = {}
  ): Promise<ReadonlyArray<EmbeddingsStoreFetchResult>> {
    if (ids.length === 0) return [];
    const sql = this.#sql as Sql;
    const byType = new Map<string, Array<{ namespace: string; type: string; id: string }>>();
    for (const id of ids) {
      const key = `${id.namespace}/${id.type}`;
      byType.set(key, [...(byType.get(key) ?? []), id]);
    }
    const scoped = await scopedRefs(
      sql,
      [...byType.values()].map(([first]) => first as { namespace: string; type: string })
    );

    type EmbeddingRow = {
      row_namespace: string;
      row_type: string;
      row_id: string;
      embedding: string;
      body: Record<string, unknown>;
      salience: number;
    };

    // Drive the join from the small VALUES list so each tuple is a primary-key
    // lookup on embeddings; model is a residual filter. The PK covers
    // the tuple, so no extra index is needed.
    const fetch = (part: typeof ids, from: ReturnType<typeof rowsFrom>) => sql<EmbeddingRow[]>`
      SELECT e.row_namespace, e.row_type, e.row_id, e.embedding::text AS embedding,
             ${sql.unsafe(HIT_BODY_SQL)} AS body, e.salience
      FROM (VALUES ${sql(part.map((id) => [id.namespace, id.type, id.id]))}) AS t(ns, ty, id)
      JOIN embeddings e
        ON e.row_namespace = t.ns AND e.row_type = t.ty AND e.row_id = t.id
      JOIN ${from} r
        ON r.namespace = e.row_namespace AND r.type = e.row_type AND r.id = e.row_id
      WHERE e.model = ${model}
        AND e.embedding IS NOT NULL
        AND r.deleted_at IS NULL
    `;
    // One statement per type, so each id is looked up in its own type's table only.
    const rows = (
      await Promise.all(
        scoped
          .filter((s) => s.ref !== undefined)
          .map((s) => fetch(byType.get(`${s.namespace}/${s.type}`) ?? [], rowsFrom(sql, [s])))
      )
    ).flat();

    const chunksOf = new Map<string, Float32Array[]>();
    if (opts.chunks === true && rows.length > 0) {
      const found = await sql<Array<{ k: string; embedding: string }>>`
        SELECT c.row_namespace || '/' || c.row_type || '/' || c.row_id AS k, c.embedding::text AS embedding
        FROM (VALUES ${sql(rows.map((r) => [r.row_namespace, r.row_type, r.row_id]))}) AS t(ns, ty, id)
        JOIN embedding_chunks c ON c.row_namespace = t.ns AND c.row_type = t.ty AND c.row_id = t.id
        WHERE c.model = ${model}
        ORDER BY c.row_namespace, c.row_type, c.row_id, c.chunk_no
      `;
      for (const f of found)
        chunksOf.set(f.k, [...(chunksOf.get(f.k) ?? []), parseVectorText(f.embedding)]);
    }

    return rows.map((r) => ({
      namespace: r.row_namespace,
      type: r.row_type,
      id: r.row_id,
      row: r.body,
      vector: parseVectorText(r.embedding),
      ...(opts.chunks === true
        ? { chunks: chunksOf.get(`${r.row_namespace}/${r.row_type}/${r.row_id}`) ?? [] }
        : {}),
      salience: r.salience
    }));
  }

  async selectCandidates(selector: CandidateSelector, model: string): Promise<Candidate[]> {
    const sql = this.#sql as Sql;
    const scoped = await scopedRefs(sql, selector.scopes);
    const arms = scoped.flatMap((s) => (s.ref === undefined ? [] : [{ ...s, ref: s.ref }]));
    if (arms.length === 0) return [];

    // Per scope, the live ids its exclusions keep, without building the row.
    // starts_with(), not LIKE: a caller-supplied prefix is matched literally.
    // Only a scalar value (jsonb_typeof) is excluded, as the in-memory side
    // coerces only string/number/boolean via String(value). COALESCE keeps a
    // row whose field is absent (NULL), which an exclusion never matches.
    let kept = sql``;
    for (const [i, { namespace, type, ref }] of arms.entries()) {
      let keep = sql`x.deleted_at IS NULL`;
      for (const { field, prefix } of selector.excludeTextPrefixes) {
        keep = sql`${keep} AND NOT COALESCE(
          jsonb_typeof(${sql.unsafe(ref.json('x', field))}) IN ('string', 'number', 'boolean')
          AND starts_with(${sql.unsafe(ref.text('x', field))}, ${prefix}::text), false)`;
      }
      kept = sql`${kept}${sql.unsafe(i === 0 ? '' : ' UNION ALL ')}SELECT ${namespace}::text AS namespace, ${type}::text AS type, x.id FROM ${sql.unsafe(ref.from)} x WHERE ${keep}`;
    }

    // No HNSW GUCs: this is an exhaustive scoped scan, not a kNN, so `model`
    // can sit in the WHERE.
    //
    // The ORDER BY and LIMIT run over ids alone; only the picked rows have
    // their vector text and row built, through a LATERAL that OFFSET 0 keeps
    // from being flattened into a join over every row.
    //
    // ORDER BY pins COLLATE "C" (byte order) to match the in-memory store's
    // comparator; the database collation would order case and punctuation
    // differently, and candidate order is part of the contract.
    const rows = await sql<
      Array<{
        row_namespace: string;
        row_type: string;
        row_id: string;
        embedding: string;
        body: Record<string, unknown>;
      }>
    >`
      WITH picked AS (
        SELECT e.row_namespace, e.row_type, e.row_id
        FROM embeddings e
        JOIN (${kept}) k
          ON k.namespace = e.row_namespace AND k.type = e.row_type AND k.id = e.row_id
        WHERE e.model = ${model}
          AND e.embedding IS NOT NULL
        ORDER BY e.row_namespace COLLATE "C" ASC, e.row_type COLLATE "C" ASC, e.row_id COLLATE "C" ASC
        LIMIT ${selector.limit}
      )
      SELECT p.row_namespace, p.row_type, p.row_id, e.embedding::text AS embedding, b.body
      FROM picked p
      JOIN embeddings e
        ON e.row_namespace = p.row_namespace AND e.row_type = p.row_type AND e.row_id = p.row_id
      CROSS JOIN LATERAL (
        SELECT ${sql.unsafe(ROW_BODY_SQL)} AS body FROM ${rowsFrom(sql, arms)} r
        WHERE r.namespace = p.row_namespace AND r.type = p.row_type AND r.id = p.row_id
        OFFSET 0
      ) b
      ORDER BY p.row_namespace COLLATE "C" ASC, p.row_type COLLATE "C" ASC, p.row_id COLLATE "C" ASC
    `;

    return rows.map((r) => ({
      namespace: r.row_namespace,
      type: r.row_type,
      id: r.row_id,
      vector: parseVectorText(r.embedding),
      row: r.body
    }));
  }

  async staleRowIds(input: {
    namespace: string;
    type: string;
    model: string;
    afterId: string;
    limit: number;
  }): Promise<string[]> {
    const sql = this.#sql as Sql;
    const ref = await typeTableRef(sql, input.namespace, input.type);
    if (ref === undefined) return [];
    const rows = rowsFrom(sql, [{ namespace: input.namespace, type: input.type, ref }]);
    const found = await sql<Array<{ id: string }>>`
      SELECT r.id FROM ${rows} r
      WHERE r.namespace = ${input.namespace}
        AND r.type      = ${input.type}
        AND r.deleted_at IS NULL
        AND r.id > ${input.afterId}
        AND NOT EXISTS (
          SELECT 1 FROM embeddings e
          WHERE e.row_namespace = r.namespace
            AND e.row_type      = r.type
            AND e.row_id        = r.id
            AND (e.model = ${input.model} OR e.model = ${UNINDEXABLE_MODEL})
            AND (r.updated_at IS NULL OR e.updated_at >= r.updated_at)
        )
      ORDER BY r.id
      LIMIT ${input.limit}
    `;
    return found.map((r) => r.id);
  }

  /**
   * Deletes every embedding whose backing row is missing or soft-deleted.
   * Needed because `embeddings` has no FK to the type tables and no
   * dataset delete path touches it; tombstones are terminal, so soft-deleted
   * rows are safe to collect immediately. Run as a sweep stage by the binary.
   *
   * @returns number of orphaned embeddings deleted.
   */
  async purgeOrphans(): Promise<number> {
    return purgeTypeTableOrphans(this.#sql as Sql, 'embeddings');
  }
}
