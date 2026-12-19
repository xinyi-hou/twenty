import { encodeCursorData } from 'src/engine/api/common/utils/cursors.util';
import { SearchService } from 'src/engine/core-modules/search/services/search.service';

jest.mock(
  'src/engine/api/common/common-query-parsers/common-query.parser',
  () => ({
    CommonQueryParser: class {
      applyFilterToBuilder = jest.fn();
      applyDeletedAtToBuilder = jest.fn();
    },
  }),
);

jest.mock(
  'src/engine/core-modules/search/utils/get-search-object-rank',
  () => ({
    getSearchObjectRank: () => ({ groupRank: 1, priorityRank: 5 }),
  }),
);

const ids = Array.from({ length: 13 }, (_, index) =>
  String(index + 1).padStart(2, '0'),
);

const cursorFor = (id: string, name = 'person', score = 0) =>
  encodeCursorData({
    lastRecordId: id,
    lastObjectNameSingular: name,
    lastRanks: { tsRankCD: score, tsRank: score },
  });

const setup = () => {
  const query = () => {
    let after = '';
    let limit = 0;

    return {
      select: jest.fn(),
      addSelect: jest.fn(),
      andWhere(condition: string | { whereFactory: (qb: unknown) => void }) {
        if (typeof condition !== 'string') {
          condition.whereFactory({
            where: (sql: string, params: { lastRecordId: string }) => {
              expect(sql).toBe('id > :lastRecordId');
              after = params.lastRecordId;
            },
          });
        }
      },
      orderBy() {
        return this;
      },
      take(size: number) {
        limit = size;

        return this;
      },
      getRawMany: async () =>
        ids
          .filter((id) => id > after)
          .slice(0, limit)
          .map((id) => ({ id })),
    };
  };
  const transaction = {
    executeRawQuery: jest.fn(),
    getRepository: () => ({
      internalContext: {},
      createQueryBuilder: query,
    }),
  };
  const service: SearchService = Object.assign(
    Object.create(SearchService.prototype),
    {
      twentyConfigService: { get: () => 1000 },
      workspaceOrmManager: {
        runInWorkspaceTransaction: (
          run: (scope: typeof transaction) => unknown,
        ) => run(transaction),
      },
      getImageIdentifierColumns: () => [],
      getLabelIdentifierColumns: () => [],
    },
  );
  const fullText = jest
    .spyOn(service, 'buildSearchQueryAndGetRecords')
    .mockResolvedValue([]);
  const page = (after?: string, searchInput = '张伟') =>
    service.buildSearchQueryAndGetRecordsWithFallback({
      entityManager: {} as never,
      flatObjectMetadata: { nameSingular: 'person' } as never,
      flatFieldMetadataMaps: {} as never,
      searchObjectRankByNameSingular: new Map([
        ['person', { groupRank: 1, priorityRank: 5 }],
        ['company', { groupRank: 1, priorityRank: 4 }],
        ['task', { groupRank: 0, priorityRank: 1 }],
      ]),
      searchInput,
      searchTerms: searchInput,
      searchTermsOr: searchInput,
      filter: {},
      limit: 2,
      after,
    });

  return { page, fullText, transaction };
};

describe('CJK search fallback pagination', () => {
  it('visits all 13 records once with a two-row page and one lookahead', async () => {
    const { page } = setup();
    const seen: string[] = [];

    for (let index = 0; index < 7; index++) {
      const rows = await page(
        index ? cursorFor(seen[seen.length - 1]) : undefined,
      );

      expect(rows.length).toBe(index < 6 ? 3 : 1);
      seen.push(...rows.slice(0, 2).map((row) => row.id));
    }

    expect(seen).toEqual(ids);
  });

  it('includes zero-rank hits after a ranked hit on another object', async () => {
    const { page } = setup();

    expect(
      (await page(cursorFor('09', 'company', 1))).map(({ id }) => id),
    ).toEqual(ids.slice(0, 3));
  });

  it('does not switch an exhausted peer object to substring matching', async () => {
    const { page, fullText, transaction } = setup();

    fullText
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: '01', tsRank: 1, tsRankCD: 1 } as never]);
    expect(await page(cursorFor('01', 'company', 1))).toEqual([]);
    expect(transaction.executeRawQuery).not.toHaveBeenCalled();
  });

  it('skips exhausted ranked hits, earlier groups and non-CJK input', async () => {
    const { page, transaction } = setup();

    expect(await page(cursorFor('01', 'person', 1))).toEqual([]);
    expect(await page(cursorFor('01', 'task'))).toEqual([]);
    expect(await page(cursorFor('01'), 'Alice')).toEqual([]);
    expect(transaction.executeRawQuery).not.toHaveBeenCalled();
  });
});
