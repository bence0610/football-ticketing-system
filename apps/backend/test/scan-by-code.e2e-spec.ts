import './setup/test-env';

import { randomUUID } from 'crypto';
import request from 'supertest';
import { Server } from 'http';
import {
  Competition,
  LoyaltyTier,
  LoyaltyTransaction,
  LoyaltyTransactionSource,
  Match,
  MatchStatus,
  Seat,
  SeatCategory,
  Ticket,
  TicketSource,
  TicketStatus,
  User,
  UserRole,
} from '../src/database/entities';
import { QrService } from '../src/modules/qr/qr.service';
import { closeTestApp, createTestApp, TestContext } from './helpers/app.helper';
import { createGateUser, seedSeasonPass, truncateAll } from './helpers/db.helper';

/**
 * Manual entry: the steward types the short code under the QR (the last 8 hex digits of the ticket
 * id) and gets exactly the verdicts a QR scan gives, for the gate's current match only.
 */
describe('Scan by short code (E2E)', () => {
  let ctx: TestContext;
  let server: Server;

  beforeAll(async () => {
    ctx = await createTestApp();
    server = ctx.httpServer;
  });
  afterAll(async () => {
    if (ctx) await closeTestApp(ctx);
  });
  beforeEach(async () => {
    await truncateAll(ctx.dataSource);
    await ctx.redis.flushdb();
  });

  async function stewardToken(role: UserRole = UserRole.GATE): Promise<string> {
    const gate = await createGateUser(ctx.dataSource, {
      email: `gate-${randomUUID().slice(0, 8)}@kte.hu`,
    });
    if (role !== UserRole.GATE) {
      await ctx.dataSource.getRepository(User).update({ id: gate.user.id }, { role });
    }
    const login = await request(server)
      .post('/api/auth/login')
      .send({ email: gate.user.email, password: gate.plainPassword });
    expect(login.status).toBe(200);
    return login.body.accessToken as string;
  }

  async function fan(name = 'anna'): Promise<User> {
    const repo = ctx.dataSource.getRepository(User);
    return repo.save(
      repo.create({
        email: `${name}-${randomUUID().slice(0, 8)}@kte.hu`,
        passwordHash: 'x',
        firstName: name,
        lastName: 'Teszt',
        role: UserRole.FAN,
        loyaltyTier: LoyaltyTier.BRONZE,
        loyaltyPoints: 0,
        emailVerified: true,
        twoFactorEnabled: false,
        isActive: true,
      }),
    );
  }

  async function match(status = MatchStatus.ON_SALE, hoursFromNow = 1): Promise<Match> {
    const repo = ctx.dataSource.getRepository(Match);
    return repo.save(
      repo.create({
        homeTeam: 'Kecskeméti TE',
        awayTeam: 'Teszt FC',
        competition: Competition.NB1,
        venue: 'Széktói Stadion',
        kickoffAt: new Date(Date.now() + hoursFromNow * 3_600_000),
        status,
        capacity: 50,
        basePrice: '3000.00',
        isSeasonPassEligible: true,
      }),
    );
  }

  let seatNo = 0;
  async function seat(): Promise<Seat> {
    const repo = ctx.dataSource.getRepository(Seat);
    seatNo += 1;
    return repo.save(
      repo.create({
        section: 'D/1',
        row: '1',
        number: seatNo,
        category: SeatCategory.STANDARD,
        priceModifier: '1.00',
        isAccessible: false,
        isActive: true,
      }),
    );
  }

  /** A uuid whose last 8 hex digits are `tail`. */
  const idWithTail = (tail: string): string => `${randomUUID().slice(0, 28)}${tail}`;

  async function ticket(
    m: Match,
    owner: User,
    options: {
      status?: TicketStatus;
      source?: TicketSource;
      seasonPassId?: string;
      seatId?: string;
      tail?: string;
    } = {},
  ): Promise<Ticket> {
    const repo = ctx.dataSource.getRepository(Ticket);
    const source = options.source ?? TicketSource.SINGLE;
    return repo.save(
      repo.create({
        ...(options.tail ? { id: idWithTail(options.tail) } : {}),
        matchId: m.id,
        seatId: options.seatId ?? (await seat()).id,
        userId: owner.id,
        seasonPassId: options.seasonPassId,
        status: options.status ?? TicketStatus.PAID,
        source,
        pricePaid: source === TicketSource.SINGLE ? '3000.00' : '0.00',
        currency: 'HUF',
        qrCode: `KTE-${randomUUID()}`,
        qrJti: randomUUID(),
      }),
    );
  }

  /** The code exactly as the fan's QR dialog shows it: `XXXX-XXXX`. */
  const shown = (t: Ticket): string => {
    const tail = t.id.replace(/-/g, '').slice(-8).toUpperCase();
    return `${tail.slice(0, 4)}-${tail.slice(4)}`;
  };

  const redeem = (token: string, matchId: string, code: string): request.Test =>
    request(server)
      .post('/api/tickets/scan-by-code')
      .set('Authorization', `Bearer ${token}`)
      .send({ matchId, code });

  const reload = (t: Ticket): Promise<Ticket> =>
    ctx.dataSource.getRepository(Ticket).findOneByOrFail({ id: t.id });
  const attendance = (userId: string): Promise<LoyaltyTransaction[]> =>
    ctx.dataSource.getRepository(LoyaltyTransaction).find({
      where: { userId, source: LoyaltyTransactionSource.ATTENDANCE },
    });

  describe('verdicts match the QR scan', () => {
    it('admits a paid ticket, marks it used and awards the attendance points', async () => {
      const token = await stewardToken();
      const anna = await fan();
      const m = await match();
      const t = await ticket(m, anna);

      const res = await redeem(token, m.id, shown(t));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        result: 'ok',
        ticketId: t.id,
        source: 'single',
        holderName: 'Teszt anna',
      });
      expect(res.body.match.id).toBe(m.id);
      expect(res.body.seat).toBeDefined();
      expect((await reload(t)).status).toBe(TicketStatus.USED);
      expect(await attendance(anna.id)).toHaveLength(1);
    });

    it('takes the code in lower case, without the dash or with spaces around it', async () => {
      const token = await stewardToken();
      const m = await match();
      const a = await ticket(m, await fan('a'), { tail: 'abcd0123' });
      const b = await ticket(m, await fan('b'), { tail: 'beef4567' });
      const c = await ticket(m, await fan('c'), { tail: '0123cafe' });
      expect((await redeem(token, m.id, 'abcd0123')).body.ticketId).toBe(a.id);
      expect((await redeem(token, m.id, 'BEEF-4567')).body.ticketId).toBe(b.id);
      expect((await redeem(token, m.id, '0123 CAFE')).body.ticketId).toBe(c.id);
    });

    it('a second redeem is already_used, with who and where, and awards nothing twice', async () => {
      const token = await stewardToken();
      const anna = await fan();
      const m = await match();
      const t = await ticket(m, anna);
      expect((await redeem(token, m.id, shown(t))).body.result).toBe('ok');

      const again = await redeem(token, m.id, shown(t));
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({
        success: false,
        result: 'already_used',
        ticketId: t.id,
        holderName: 'Teszt anna',
      });
      expect(again.body.scannedAt).toBeDefined();
      expect(again.body.seat).toBeDefined();
      expect(await attendance(anna.id)).toHaveLength(1);
    });

    it('a ticket already used by its QR is already_used by the code too', async () => {
      const token = await stewardToken();
      const m = await match();
      const t = await ticket(m, await fan(), { status: TicketStatus.USED });
      expect((await redeem(token, m.id, shown(t))).body).toMatchObject({
        success: false,
        result: 'already_used',
      });
    });

    it.each([
      [TicketStatus.CANCELLED, 'ticket_status_cancelled'],
      [TicketStatus.REFUNDED, 'ticket_status_refunded'],
      [TicketStatus.PENDING_PAYMENT, 'ticket_status_pending_payment'],
    ])('a %s ticket is invalid (%s) and stays as it is', async (status, message) => {
      const token = await stewardToken();
      const anna = await fan();
      const m = await match();
      const t = await ticket(m, anna, { status });
      const res = await redeem(token, m.id, shown(t));
      expect(res.body).toMatchObject({ success: false, result: 'invalid', message });
      expect((await reload(t)).status).toBe(status);
      expect(await attendance(anna.id)).toHaveLength(0);
    });

    it('an expired ticket is expired', async () => {
      const token = await stewardToken();
      const m = await match();
      const t = await ticket(m, await fan(), { status: TicketStatus.EXPIRED });
      expect((await redeem(token, m.id, shown(t))).body).toMatchObject({
        success: false,
        result: 'expired',
      });
    });

    it.each([
      [MatchStatus.CANCELLED, 'match_cancelled'],
      [MatchStatus.POSTPONED, 'match_postponed'],
    ])('a ticket for a %s match is %s and stays unused', async (status, result) => {
      const token = await stewardToken();
      const anna = await fan();
      const m = await match(status);
      const t = await ticket(m, anna);
      const res = await redeem(token, m.id, shown(t));
      expect(res.body).toMatchObject({ success: false, result });
      expect((await reload(t)).status).toBe(TicketStatus.PAID);
      expect(await attendance(anna.id)).toHaveLength(0);
    });

    it('outside the scan window it is not_today (too early / too late), the ticket stays PAID', async () => {
      const token = await stewardToken();
      const early = await match(MatchStatus.ON_SALE, 24 * 60);
      const late = await match(MatchStatus.ON_SALE, -24 * 7);
      const te = await ticket(early, await fan('early'));
      const tl = await ticket(late, await fan('late'));
      expect((await redeem(token, early.id, shown(te))).body).toMatchObject({
        success: false,
        result: 'not_today',
        message: 'too_early',
      });
      expect((await redeem(token, late.id, shown(tl))).body).toMatchObject({
        success: false,
        result: 'not_today',
        message: 'too_late',
      });
      expect((await reload(te)).status).toBe(TicketStatus.PAID);
      expect((await reload(tl)).status).toBe(TicketStatus.PAID);
    });

    it('a season-pass entry shows the pass holder and credits the holder', async () => {
      const token = await stewardToken();
      const buyer = await fan('parent');
      const holder = await fan('kid');
      const m = await match();
      const passSeat = await seat();
      const pass = await seedSeasonPass(ctx.dataSource, {
        userId: buyer.id,
        seatId: passSeat.id,
        holderName: 'Kis Gyerek',
        holderUserId: holder.id,
      });
      const t = await ticket(m, buyer, {
        source: TicketSource.SEASON_PASS,
        seasonPassId: pass.id,
        seatId: passSeat.id,
      });
      const res = await redeem(token, m.id, shown(t));
      expect(res.body).toMatchObject({
        success: true,
        result: 'ok',
        source: 'season_pass',
        holderName: 'Kis Gyerek',
      });
      expect(await attendance(holder.id)).toHaveLength(1);
      expect(await attendance(buyer.id)).toHaveLength(0);
    });

    it('a loan entry shows and credits the borrower, not the lender', async () => {
      const token = await stewardToken();
      const lender = await fan('lender');
      const borrower = await fan('borrower');
      const m = await match();
      const passSeat = await seat();
      const pass = await seedSeasonPass(ctx.dataSource, { userId: lender.id, seatId: passSeat.id });
      const t = await ticket(m, borrower, {
        source: TicketSource.LOAN,
        seasonPassId: pass.id,
        seatId: passSeat.id,
      });
      const res = await redeem(token, m.id, shown(t));
      expect(res.body).toMatchObject({
        success: true,
        result: 'ok',
        source: 'loan',
        holderName: 'Teszt borrower',
      });
      expect(await attendance(borrower.id)).toHaveLength(1);
      expect(await attendance(lender.id)).toHaveLength(0);
    });
  });

  describe('lookup', () => {
    it('finds the ticket among the current match’s tickets only', async () => {
      const token = await stewardToken();
      const current = await match();
      const other = await match();
      const elsewhere = await ticket(other, await fan('x'), { tail: '68e404a1' });
      const res = await redeem(token, current.id, '68E4-04A1');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: false,
        result: 'invalid',
        message: 'code_not_found',
      });
      expect((await reload(elsewhere)).status).toBe(TicketStatus.PAID);
    });

    it('a code no ticket has is invalid (code_not_found)', async () => {
      const token = await stewardToken();
      const m = await match();
      await ticket(m, await fan());
      expect((await redeem(token, m.id, 'FFFF-FFFF')).body).toMatchObject({
        success: false,
        result: 'invalid',
        message: 'code_not_found',
      });
    });

    it('refuses rather than guesses when two tickets of the match share the code', async () => {
      const token = await stewardToken();
      const m = await match();
      const a = await ticket(m, await fan('a'), { tail: '68e404a1' });
      const b = await ticket(m, await fan('b'), { tail: '68E404A1' });
      expect(a.id).not.toBe(b.id);
      const res = await redeem(token, m.id, '68E4-04A1');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: false,
        result: 'invalid',
        message: 'code_ambiguous',
      });
      expect(res.body.ticketId).toBeUndefined();
      expect((await reload(a)).status).toBe(TicketStatus.PAID);
      expect((await reload(b)).status).toBe(TicketStatus.PAID);
    });

    it('the same code in another match does not make it ambiguous', async () => {
      const token = await stewardToken();
      const m = await match();
      const other = await match();
      const mine = await ticket(m, await fan('a'), { tail: '68e404a1' });
      await ticket(other, await fan('b'), { tail: '68e404a1' });
      const res = await redeem(token, m.id, '68E4-04A1');
      expect(res.body).toMatchObject({ success: true, result: 'ok', ticketId: mine.id });
    });

    it('rejects a malformed code or match id (400)', async () => {
      const token = await stewardToken();
      const m = await match();
      for (const code of ['', '68E4', '68E4-04A1-FF', 'ZZZZ-ZZZZ', 'x'.repeat(40)]) {
        expect((await redeem(token, m.id, code)).status).toBe(400);
      }
      expect((await redeem(token, 'not-a-uuid', '68E4-04A1')).status).toBe(400);
    });
  });

  describe('who may redeem, and how often', () => {
    it('admin and super_admin may; a fan and a visitor may not', async () => {
      const m = await match();
      const anna = await fan();
      const t1 = await ticket(m, anna);
      const t2 = await ticket(m, anna);
      const admin = await stewardToken(UserRole.ADMIN);
      const superAdmin = await stewardToken(UserRole.SUPER_ADMIN);
      expect((await redeem(admin, m.id, shown(t1))).body.result).toBe('ok');
      expect((await redeem(superAdmin, m.id, shown(t2))).body.result).toBe('ok');

      const reg = await request(server)
        .post('/api/auth/register')
        .send({
          email: `fan-${randomUUID().slice(0, 8)}@kte.hu`,
          password: 'Teszt1234!',
          firstName: 'Teszt',
          lastName: 'Elek',
        });
      expect(reg.status).toBe(201);
      const t3 = await ticket(m, anna);
      const asFan = await redeem(reg.body.accessToken as string, m.id, shown(t3));
      expect(asFan.status).toBe(403);
      const anonymous = await request(server)
        .post('/api/tickets/scan-by-code')
        .send({ matchId: m.id, code: shown(t3) });
      expect(anonymous.status).toBe(401);
      expect((await reload(t3)).status).toBe(TicketStatus.PAID);
    });

    it('is rate limited per steward (429), without touching another steward', async () => {
      const m = await match();
      const busy = await stewardToken();
      const other = await stewardToken();
      for (let i = 0; i < 30; i++) {
        expect((await redeem(busy, m.id, 'FFFF-FFFF')).status).toBe(200);
      }
      const blocked = await redeem(busy, m.id, 'FFFF-FFFF');
      expect(blocked.status).toBe(429);
      expect(blocked.body.code).toBe('rate_limited');
      expect((await redeem(other, m.id, 'FFFF-FFFF')).status).toBe(200);
    });
  });

  it('the full-token scan still works next to it', async () => {
    const token = await stewardToken();
    const m = await match();
    const anna = await fan();
    const t = await ticket(m, anna);
    const { token: qr } = await ctx.app.get(QrService).generateForTicket(t.id, t.qrJti);
    const res = await request(server)
      .patch(`/api/tickets/${t.id}/scan`)
      .set('Authorization', `Bearer ${token}`)
      .send({ token: qr });
    expect(res.body).toMatchObject({ success: true, result: 'ok' });
  });
});
