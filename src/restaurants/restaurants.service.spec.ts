/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- test fakes are untyped by design */
import {
  BadRequestException,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import mongoose from 'mongoose';
import { RestaurantsService } from './restaurants.service';
import { QueryRestaurantsDto } from './dto/query-restaurants.dto';

/**
 * Pins the listing, similar-places, compare, image-search and chat rules.
 *
 * The model is a small in-memory fake that really filters, sorts and limits, so
 * a wrong query shows up as a wrong result rather than as a passing mock.
 */
type Doc = Record<string, any>;

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return (cond as Doc[]).every((f) => matches(doc, f));
    const value = doc[key];
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (cond instanceof RegExp) return values.some((v) => cond.test(String(v)));
    if (cond instanceof mongoose.Types.ObjectId)
      return String(value) === String(cond);
    if (cond === null || typeof cond !== 'object') return values.includes(cond);
    return Object.entries(cond as Doc).every(([op, arg]) => {
      if (op === '$ne') return String(value) !== String(arg);
      if (op === '$in')
        return (arg as unknown[]).map(String).includes(String(value));
      if (op === '$all')
        return (arg as unknown[]).every((a) => values.includes(a));
      if (op === '$exists') return (value !== undefined) === arg;
      if (op === '$gt') return value > (arg as number);
      if (op === '$gte') return value >= (arg as number);
      if (op === '$lt') return value < (arg as number);
      if (op === '$options') return true;
      if (op === '$regex') {
        const re = new RegExp(arg as string | RegExp, (cond as Doc).$options);
        return values.some((v) => re.test(String(v)));
      }
      throw new Error(`fake model: unsupported operator ${op}`);
    });
  });
}

function chain(rows: Doc[]) {
  const q = {
    sort(spec: Record<string, 1 | -1>) {
      const [[field, dir]] = Object.entries(spec);
      return chain(
        [...rows].sort((a, b) => ((a[field] ?? 0) - (b[field] ?? 0)) * dir),
      );
    },
    skip: (n: number) => chain(rows.slice(n)),
    limit: (n: number) => chain(rows.slice(0, n)),
    lean: () => q,
    exec: () => Promise.resolve(rows.map((r) => ({ ...r }))),
  };
  return q;
}

function fakeModel(docs: Doc[]) {
  return {
    find: (filter: Doc = {}) => chain(docs.filter((d) => matches(d, filter))),
    findById: (id: string) => ({
      lean: () => ({
        exec: () =>
          Promise.resolve(
            docs.find((d) => String(d._id) === String(id)) ?? null,
          ),
      }),
    }),
    countDocuments: (filter: Doc = {}) => ({
      exec: () =>
        Promise.resolve(docs.filter((d) => matches(d, filter)).length),
    }),
    exists: (filter: Doc) => ({
      exec: () => Promise.resolve(docs.find((d) => matches(d, filter)) ?? null),
    }),
  };
}

const oid = () => new mongoose.Types.ObjectId();

function place(name: string, extra: Doc = {}): Doc {
  return {
    _id: oid(),
    tenQuan: name,
    tags: ['Hà Nội', 'Quận Ba Đình', 'Phở'],
    diaChi: 'Ba Đình, Hà Nội',
    diemTrungBinh: 8,
    diemTrungBinhAdj: 8,
    ...extra,
  };
}

function build(docs: Doc[], ai: Doc = {}) {
  const aiService = {
    recommend: jest.fn().mockResolvedValue(null),
    chat: jest.fn(),
    predictFood: jest.fn(),
    ...ai,
  };
  const service = new RestaurantsService(
    fakeModel(docs) as any,
    aiService as any,
  );
  return { service, aiService };
}

/** The pipe exactly as src/main.ts configures it. */
const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: false },
});
const toQuery = (raw: unknown): Promise<QueryRestaurantsDto> =>
  pipe.transform(raw, { type: 'query', metatype: QueryRestaurantsDto });

const names = (rows: any[]) => rows.map((r) => r.tenQuan);

describe('RestaurantsService', () => {
  describe('B-a: similar places', () => {
    const source = () =>
      place('gốc', { tags: ['Hà Nội', 'Quận Ba Đình', 'Phở', 'Máy lạnh'] });

    it('keeps only same-city places with the first descriptive tag, never itself', async () => {
      const src = source();
      const { service } = build([
        src,
        place('đúng', { tags: ['Hà Nội', 'Quận Đống Đa', 'Phở'] }),
        place('khác thành phố', {
          tags: ['Hồ Chí Minh', 'Quận 1', 'Phở', 'Máy lạnh'],
        }),
        place('chỉ trùng tag thứ hai', {
          tags: ['Hà Nội', 'Quận Ba Đình', 'Bún', 'Máy lạnh'],
        }),
        place('tag chỉ chứa chuỗi con', {
          tags: ['Hà Nội', 'Quận Ba Đình', 'Phở cuốn'],
        }),
      ]);
      const result = await service.findSimilar(String(src._id));
      expect(names(result.data)).toEqual(['đúng']);
    });

    it('takes the best adjusted scores before cutting the candidate pool', async () => {
      const src = source();
      const others = Array.from({ length: 450 }, (_, i) =>
        place(`q${i}`, { diemTrungBinhAdj: 5 + i / 100 }),
      );
      const { service } = build([src, ...others]);
      const result = await service.findSimilar(String(src._id), 3);
      expect(names(result.data)).toEqual(['q449', 'q448', 'q447']);
    });

    it.each(['abc', '', 'quán-phở', '{"$gt":""}'])(
      'rejects malformed id %p with 400',
      async (id) => {
        const { service } = build([]);
        await expect(service.findSimilar(id)).rejects.toBeInstanceOf(
          BadRequestException,
        );
      },
    );

    it('answers an unknown id with 404', async () => {
      const { service } = build([source()]);
      await expect(service.findSimilar(String(oid()))).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it.each([
      ['city and district only', ['Hà Nội', 'Quận Ba Đình']],
      ['city only', ['Hà Nội']],
      ['empty tags', []],
      ['no tags field', undefined],
    ])('does not throw for a source with %s', async (_label, tags) => {
      const src = place('gốc', { tags });
      const { service } = build([src, place('khác')]);
      await expect(service.findSimilar(String(src._id))).resolves.toMatchObject(
        {
          data: expect.any(Array),
        },
      );
    });
  });

  describe('B-b: compare', () => {
    async function scoreRow(scores: number[]) {
      const docs = scores.map((s, i) =>
        place(`q${i}`, { diemTrungBinhAdj: s }),
      );
      const { service } = build(docs);
      const result = await service.compare(docs.map((d) => String(d._id)));
      return result.rows.find((r) => r.key === 'diemTrungBinh')!;
    }

    it.each([
      [[8, 8], null],
      [[7, 9], 1],
      [[9, 7], 0],
      [[9, 9, 7], null],
      [[7, 9, 9], null],
      [[7, 9, 8], 1],
    ])('scores %p → winner %p', async (scores, winner) => {
      expect((await scoreRow(scores)).winner).toBe(winner);
    });

    it('gives the distance row to the nearer place, and a draw when equal', async () => {
      const near = place('gần', { lat: 21.03, lon: 105.85 });
      const far = place('xa', { lat: 21.1, lon: 105.85 });
      const twin = place('bằng', { lat: 21.03, lon: 105.85 });
      const { service } = build([near, far, twin]);
      const row = async (a: Doc, b: Doc) =>
        (
          await service.compare([String(a._id), String(b._id)], 21.02, 105.85)
        ).rows.find((r) => r.key === 'distance')!.winner;
      await expect(row(far, near)).resolves.toBe(1);
      await expect(row(near, twin)).resolves.toBeNull();
    });
  });

  describe('B-c: list ordering', () => {
    // AI relevance: b, c, a. Score and distance each give a different order.
    const a = place('a', {
      diemTrungBinhAdj: 9,
      diemTrungBinh: 9,
      diemChatLuongAdj: 6,
      lat: 21.01,
      lon: 105.85,
    });
    const b = place('b', {
      diemTrungBinhAdj: 7,
      diemTrungBinh: 10,
      diemChatLuongAdj: 7,
      lat: 21.05,
      lon: 105.85,
    });
    const c = place('c', {
      diemTrungBinhAdj: 8,
      diemTrungBinh: 8,
      diemChatLuongAdj: 9,
      lat: 21.2,
      lon: 105.85,
    });
    const here = { userLat: '21.0', userLon: '105.85' };

    async function list(raw: Doc) {
      const { service } = build([a, b, c], {
        recommend: jest.fn().mockResolvedValue({
          scores: [b, c, a].map((d) => ({ id: String(d._id) })),
          sort_by: 'relevance',
        }),
      });
      return names((await service.findAll(await toQuery(raw))).data);
    }

    it('leaves `order` unset in the DTO when the client sends none', async () => {
      expect((await toQuery({})).order).toBeUndefined();
    });

    it('keeps the relevance order when no sort was chosen', async () => {
      await expect(list({ search: 'phở' })).resolves.toEqual(['b', 'c', 'a']);
    });

    it.each([
      [{ sortBy: 'diemChatLuong' }, ['c', 'b', 'a']],
      [{ sortBy: 'diemChatLuong', order: 'desc' }, ['c', 'b', 'a']],
      [{ sortBy: 'diemChatLuong', order: 'asc' }, ['a', 'b', 'c']],
      [{ sortBy: 'diemTrungBinh', order: 'asc' }, ['b', 'c', 'a']],
      [{ sortBy: 'distance', ...here }, ['a', 'b', 'c']],
      [{ sortBy: 'distance', order: 'desc', ...here }, ['c', 'b', 'a']],
    ])('follows the chosen sort over relevance: %p', async (sort, expected) => {
      await expect(list({ search: 'phở', ...sort })).resolves.toEqual(expected);
    });

    describe.each([
      // With no position the distance cannot be used: a search then keeps its
      // relevance order, a plain listing falls back to the best score first.
      ['without search', {}, ['a', 'c', 'b']],
      ['with search', { search: 'phở' }, ['b', 'c', 'a']],
      ['with openNow', { openNow: 'true' }, ['a', 'c', 'b']],
    ])('distance sort %s', (_label, extra, fallback) => {
      it.each([
        ['nearest first by default', here, ['a', 'b', 'c']],
        ['nearest first with asc', { ...here, order: 'asc' }, ['a', 'b', 'c']],
        [
          'farthest first with desc',
          { ...here, order: 'desc' },
          ['c', 'b', 'a'],
        ],
        ['falls back without a position', {}, fallback],
        [
          'falls back without a position, even with asc',
          { order: 'asc' },
          fallback,
        ],
        [
          'falls back with only a latitude',
          { userLat: '21', order: 'asc' },
          fallback,
        ],
      ])('%s', async (_name, params, expected) => {
        await expect(
          list({ sortBy: 'distance', ...extra, ...params }),
        ).resolves.toEqual(expected);
      });
    });
  });

  describe('B-d: image search', () => {
    it('orders the results by adjusted score, highest first', async () => {
      const docs = [
        place('một đánh giá', { diemTrungBinh: 10, diemTrungBinhAdj: 7.7 }),
        place('tốt nhất', { diemTrungBinh: 9.2, diemTrungBinhAdj: 9 }),
        place('giữa', { diemTrungBinh: 9.5, diemTrungBinhAdj: 8.4 }),
      ];
      const { service } = build(docs, {
        predictFood: jest
          .fn()
          .mockResolvedValue({ food_name: 'Phở', confidence: 0.9 }),
        recommend: jest.fn().mockResolvedValue({
          scores: docs.map((d) => ({ id: String(d._id) })),
          sort_by: 'relevance',
        }),
      });
      const result = await service.searchByImage({
        buffer: Buffer.from('x'),
      } as any);
      expect(names(result.data)).toEqual(['tốt nhất', 'giữa', 'một đánh giá']);
    });
  });

  describe('B-e: chat cards', () => {
    async function card(item: Doc) {
      const doc = place('q');
      const { service } = build([doc], {
        chat: jest.fn().mockResolvedValue({
          reply: 'ok',
          results: [{ id: String(doc._id), ...item }],
        }),
      });
      return (await service.chat('phở')).results[0];
    }

    it.each([0, 1.5, 9998.9])('carries distance %p', async (km) => {
      expect((await card({ distance_km: km })).distance).toBe(km);
    });

    it.each([
      ['9999', { distance_km: 9999 }],
      ['null', { distance_km: null }],
      ['undefined', { distance_km: undefined }],
      ['missing', {}],
    ])(
      'has no distance field when the AI value is %s',
      async (_label, item) => {
        expect(await card(item)).not.toHaveProperty('distance');
      },
    );
  });

  describe('B-f: query validation', () => {
    const operator = { $gt: '' };

    it.each([
      'page',
      'limit',
      'sortBy',
      'order',
      'rating',
      'userLat',
      'userLon',
      'search',
      'city',
      'tag',
    ])('rejects an operator object in %s', async (field) => {
      await expect(toQuery({ [field]: operator })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('reads an operator object in openNow as false', async () => {
      expect((await toQuery({ openNow: operator })).openNow).toBe(false);
    });

    it.each(['giaCa', 'tenQuan', '$where', 'DIEMTRUNGBINH', ''])(
      'rejects sortBy=%p',
      async (sortBy) => {
        await expect(toQuery({ sortBy })).rejects.toBeInstanceOf(
          BadRequestException,
        );
      },
    );

    it('rejects a parameter the DTO does not declare', async () => {
      await expect(toQuery({ 'search[$gt]': '' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
