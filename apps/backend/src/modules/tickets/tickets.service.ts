import {
  BadRequestException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
  LoyaltyTransactionSource,
  LoyaltyTransactionType,
  MatchStatus,
  PassLoan,
  PassLoanStatus,
  Seat,
  SeasonPass,
  Sector,
  Ticket,
  TicketSource,
  TicketStatus,
  User,
} from '../../database/entities';
import { formatFullName } from '../../common/format-name';
import { DEFAULT_GATE_CONFIG, GateConfig, scanWindowState } from '../../config';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { QrService } from '../qr/qr.service';
import { loadSectorMap } from '../seats/sector-lookup';
import { TicketScanResponseDto } from './dto/scan-ticket.dto';
import { WaitlistNotificationService } from '../waitlist/waitlist-notification.service';

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    @InjectRepository(Ticket)
    private readonly ticketRepository: Repository<Ticket>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly qrService: QrService,
    @Optional()
    @Inject(forwardRef(() => WaitlistNotificationService))
    private readonly waitlistNotifier?: WaitlistNotificationService,
    @Optional() private readonly loyaltyService?: LoyaltyService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  /** The scan window around kickoff (GATE_OPENS_HOURS_BEFORE / GATE_CLOSES_HOURS_AFTER). */
  private gateWindow(): GateConfig {
    return this.configService?.get<GateConfig>('gate') ?? DEFAULT_GATE_CONFIG;
  }

  async count(): Promise<number> {
    return this.ticketRepository.count();
  }

  /** Sector rows (display name, gate) for the seats in a ticket list. */
  async sectorsByCode(): Promise<Map<string, Sector>> {
    return loadSectorMap(this.ticketRepository.manager);
  }

  async findForUser(userId: string): Promise<Ticket[]> {
    return this.ticketRepository.find({
      where: { userId },
      relations: ['match', 'seat'],
      order: { createdAt: 'DESC' },
    });
  }

  async findById(ticketId: string, userId?: string): Promise<Ticket> {
    const ticket = await this.ticketRepository.findOne({
      where: { id: ticketId },
      relations: ['match', 'seat'],
    });
    if (!ticket) {
      throw new NotFoundException(`Ticket ${ticketId} not found`);
    }
    if (userId && ticket.userId !== userId) {
      throw new NotFoundException(`Ticket ${ticketId} not found`);
    }
    return ticket;
  }

  /**
   * Generates the QR data URL for a ticket. Used by the user dashboard.
   *
   * The token includes the persisted `qr_jti` so a leaked old token can be
   * rotated (admin can simply update qr_jti on the row to invalidate it).
   */
  async getQrForOwner(
    ticketId: string,
    userId: string,
  ): Promise<{ dataUrl: string; token: string }> {
    const ticket = await this.findById(ticketId, userId);
    if (ticket.status !== TicketStatus.PAID && ticket.status !== TicketStatus.USED) {
      throw new BadRequestException(`Ticket ${ticketId} is not in a presentable state`);
    }
    const result = await this.qrService.generateForTicket(ticket.id, ticket.qrJti);
    return { dataUrl: result.dataUrl, token: result.token };
  }

  /**
   * Manual entry: the steward types the short code under the ticket's QR (the last 8 hex digits of
   * the ticket id) and the ticket is looked up among the tickets of the gate's current match only.
   * Exactly one hit runs the very same checks as a QR scan (`scanTicket`); no hit is `invalid`
   * (`code_not_found`); more than one is refused (`code_ambiguous`) - a guess could admit the wrong
   * person, and the steward is told to scan the QR instead.
   */
  async scanTicketByShortCode(
    matchId: string,
    code: string,
    scannedByUserId?: string,
  ): Promise<TicketScanResponseDto> {
    const tail = code.replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (tail.length !== 8) {
      throw new BadRequestException('A rövid kód 8 hexadecimális számjegyből áll.');
    }
    // Every status is looked at, so a used / cancelled / expired ticket gets its own verdict.
    // The last 8 characters of a uuid are inside its last group, so no dash can fall in them.
    const hits = await this.ticketRepository
      .createQueryBuilder('t')
      .select('t.id', 'id')
      .where('t.matchId = :matchId', { matchId })
      .andWhere('LOWER(RIGHT(t.id, 8)) = :tail', { tail })
      .limit(2)
      .getRawMany<{ id: string }>();
    if (hits.length === 0) {
      return { success: false, result: 'invalid', message: 'code_not_found' };
    }
    if (hits.length > 1) {
      return { success: false, result: 'invalid', message: 'code_ambiguous' };
    }
    return this.scanTicket(hits[0].id, { scannedByUserId });
  }

  /**
   * Marks a paid ticket as USED. Idempotent for repeat scans of the same
   * ticket (returns `already_used` instead of throwing).
   *
   * Optional `token` parameter validates the JWT QR before allowing the
   * scan to mutate state. If provided and invalid, the scan is rejected.
   */
  async scanTicket(
    ticketId: string,
    options: { token?: string; scannedByUserId?: string },
  ): Promise<TicketScanResponseDto> {
    // A ticket's QR token is revoked the moment it admits someone, so a second
    // scan of the same code arrives here as "revoked". That must still be told
    // apart from a bad code: the person was admitted already and the steward
    // has to redirect them. A revoked token never admits — it only gets to
    // report which of the two it is.
    let tokenRevoked = false;
    if (options.token) {
      const verification = await this.qrService.verify(options.token, 'ticket');
      const revokedForThisTicket =
        !verification.valid &&
        verification.reason === 'revoked' &&
        verification.payload?.sub === ticketId;
      if (revokedForThisTicket) {
        tokenRevoked = true;
      } else if (!verification.valid || verification.payload?.sub !== ticketId) {
        return {
          success: false,
          result: 'invalid',
          message: verification.reason ?? 'invalid_token',
        };
      }
    }

    // Set when this call is the one that admitted an entry: it can earn attendance points.
    let admittedEntry: Ticket | null = null;
    const response = await this.dataSource.transaction<TicketScanResponseDto>(async (manager) => {
      const ticketRepo = manager.getRepository(Ticket);
      const ticket = await ticketRepo.findOne({
        where: { id: ticketId },
        relations: ['match', 'seat'],
        lock: { mode: 'pessimistic_write' },
      });
      if (!ticket) {
        return { success: false, result: 'invalid', message: 'ticket_not_found' };
      }
      if (ticket.status === TicketStatus.USED) {
        // The steward has to send this person somewhere, so say who they are
        // and which seat it was — same facts as an admitted scan.
        return {
          success: false,
          result: 'already_used',
          ticketId: ticket.id,
          scannedAt: (ticket.scannedAt ?? ticket.usedAt)?.toISOString(),
          source: ticket.source,
          holderName: await this.resolveEnteringName(manager, ticket),
          ...(await this.scanDetails(ticket)),
        };
      }
      if (ticket.status === TicketStatus.EXPIRED) {
        return { success: false, result: 'expired', ticketId: ticket.id };
      }
      if (ticket.status !== TicketStatus.PAID) {
        return {
          success: false,
          result: 'invalid',
          ticketId: ticket.id,
          message: `ticket_status_${ticket.status}`,
        };
      }
      // A paid ticket for a match that has been cancelled admits nobody. This is its own
      // verdict (not "invalid", not "already used") so the steward knows the ticket is
      // genuine and the match is off. Nothing is refunded or changed here.
      if (ticket.match?.status === MatchStatus.CANCELLED) {
        return {
          success: false,
          result: 'match_cancelled',
          ticketId: ticket.id,
          source: ticket.source,
          holderName: await this.resolveEnteringName(manager, ticket),
          ...(await this.scanDetails(ticket)),
        };
      }
      // A postponed match admits nobody either: its own verdict, the ticket stays as it is.
      if (ticket.match?.status === MatchStatus.POSTPONED) {
        return {
          success: false,
          result: 'match_postponed',
          ticketId: ticket.id,
          source: ticket.source,
          holderName: await this.resolveEnteringName(manager, ticket),
          ...(await this.scanDetails(ticket)),
        };
      }
      if (tokenRevoked) {
        return { success: false, result: 'invalid', ticketId: ticket.id, message: 'revoked' };
      }
      const now = new Date();
      // A ticket (single, season-pass entry or loan entry) admits only inside the scan window of
      // its match. Outside it the ticket stays unused, nothing is recorded and no points are
      // awarded; the steward is shown which match the ticket is for.
      if (ticket.match) {
        const state = scanWindowState(ticket.match.kickoffAt, now, this.gateWindow());
        if (state !== 'open') {
          return {
            success: false,
            result: 'not_today',
            ticketId: ticket.id,
            message: state === 'early' ? 'too_early' : 'too_late',
            source: ticket.source,
            holderName: await this.resolveEnteringName(manager, ticket),
            ...(await this.scanDetails(ticket)),
          };
        }
      }
      ticket.status = TicketStatus.USED;
      ticket.usedAt = now;
      ticket.scannedAt = now;
      ticket.scannedByUserId = options.scannedByUserId;
      await ticketRepo.save(ticket);
      if (ticket.qrJti) {
        await this.qrService.revoke(ticket.qrJti);
      }
      await this.markLoanUsed(manager, ticket);
      admittedEntry = ticket;
      const holderName = await this.resolveEnteringName(manager, ticket);
      return {
        success: true,
        result: 'ok',
        ticketId: ticket.id,
        scannedAt: now.toISOString(),
        source: ticket.source,
        holderName,
        ...(await this.scanDetails(ticket)),
      };
    });
    if (admittedEntry) {
      await this.awardAttendance(admittedEntry);
    }
    return response;
  }

  /**
   * Loyalty measures attendance, not spending: the first time a person enters a match they earn
   * LOYALTY_ATTENDANCE_POINTS, once per person per match however many of their tickets are scanned.
   * Whose entry it is:
   *  - a single ticket: the buyer (their ticket got in);
   *  - a season-pass entry: the pass HOLDER's account (a holder without one has nobody to credit);
   *  - a loan entry: the borrower, who was there (the lender is paid the loan points elsewhere).
   * The ledger row's reference is built from the match and the person, so the database's unique
   * (source, reference) key is what enforces the "once": a second ticket for the same match, a pass
   * entry plus a ticket, or a repeated award all land on the same key and are refused.
   * Best effort and after the admission has committed: the gate never waits on, or fails because
   * of, the loyalty ledger.
   */
  private async awardAttendance(entry: Ticket): Promise<void> {
    if (!this.loyaltyService) return;
    try {
      const points = this.loyaltyService.getConfig().attendancePoints;
      if (points <= 0) return;
      let userId: string | null | undefined = entry.userId;
      if (entry.source === TicketSource.SEASON_PASS) {
        const pass = entry.seasonPassId
          ? await this.dataSource
              .getRepository(SeasonPass)
              .findOne({ where: { id: entry.seasonPassId } })
          : null;
        userId = pass?.holderUserId;
      }
      if (!userId) return;
      await this.loyaltyService.award({
        userId,
        type: LoyaltyTransactionType.EARN,
        source: LoyaltyTransactionSource.ATTENDANCE,
        points,
        referenceId: `match:${entry.matchId}:${userId}`,
        description: 'Részvétel',
      });
    } catch (error) {
      this.logger.error(
        `Attendance points failed for ticket ${entry.id}: ${(error as Error).message}`,
      );
    }
  }

  /**
   * A borrowed entry that was actually scanned: the loan becomes USED. That is
   * the only thing that distinguishes "lent and used" from "lent, but they did
   * not come" (COMPLETED, set later by the sweeper). This is bookkeeping after
   * the admission decision - it never feeds back into it.
   */
  private async markLoanUsed(manager: EntityManager, ticket: Ticket): Promise<void> {
    if (ticket.source !== TicketSource.LOAN || !ticket.seasonPassId) return;
    await manager.getRepository(PassLoan).update(
      {
        seasonPassId: ticket.seasonPassId,
        matchId: ticket.matchId,
        status: PassLoanStatus.ACCEPTED,
      },
      { status: PassLoanStatus.USED },
    );
  }

  /** Match and seat of a ticket, in the shape the gate screen shows. */
  private async scanDetails(
    ticket: Ticket,
  ): Promise<Pick<TicketScanResponseDto, 'match' | 'seat'>> {
    // The gate is advisory information for the steward: it never changes the verdict.
    const sector = ticket.seat
      ? (await loadSectorMap(this.ticketRepository.manager)).get(ticket.seat.section)
      : undefined;
    return {
      match: ticket.match
        ? {
            id: ticket.match.id,
            homeTeam: ticket.match.homeTeam,
            awayTeam: ticket.match.awayTeam,
            venue: ticket.match.venue,
            kickoffAt: ticket.match.kickoffAt.toISOString(),
          }
        : undefined,
      seat: ticket.seat
        ? {
            id: ticket.seat.id,
            section: ticket.seat.section,
            sectorName: sector?.name ?? ticket.seat.section,
            gate: sector?.gate ?? null,
            row: ticket.seat.row,
            number: ticket.seat.number,
            category: ticket.seat.category,
          }
        : undefined,
    };
  }

  /**
   * Name of the person who is physically entering — what the steward checks.
   *  - SEASON_PASS: the pass HOLDER (not the buyer, who may be a parent).
   *  - LOAN: the borrower (the ticket's owner), never the pass holder.
   *  - SINGLE: the ticket's owner.
   */
  private async resolveEnteringName(
    manager: EntityManager,
    ticket: Ticket,
  ): Promise<string | undefined> {
    if (ticket.source === TicketSource.SEASON_PASS && ticket.seasonPassId) {
      const pass = await manager.getRepository(SeasonPass).findOne({
        where: { id: ticket.seasonPassId },
        select: ['id', 'holderName'],
      });
      if (pass) return pass.holderName;
    }
    const user = await manager.getRepository(User).findOne({
      where: { id: ticket.userId },
      select: ['id', 'firstName', 'lastName'],
    });
    return user ? formatFullName(user) || undefined : undefined;
  }

  /** Display name of the sector a cancelled ticket's seat is in, for the waitlist mail; best effort. */
  private async freedSectorName(ticket: Ticket): Promise<string | undefined> {
    try {
      const seat = await this.dataSource.getRepository(Seat).findOne({
        where: { id: ticket.seatId },
      });
      if (!seat) return undefined;
      const sectors = await loadSectorMap(this.ticketRepository.manager);
      return sectors.get(seat.section)?.name ?? `${seat.section} szektor`;
    } catch {
      return undefined;
    }
  }

  /**
   * Cancels or refunds a ticket. The seat returns to the available pool, so
   * the next person on the match's waitlist (if any) is notified.
   *
   * Designed to be safe to call from admin tooling and from Stripe refund
   * webhooks — idempotent for repeated calls.
   */
  async cancelTicket(
    ticketId: string,
    options: { reason: 'refunded' | 'cancelled'; actorUserId?: string } = { reason: 'cancelled' },
  ): Promise<Ticket> {
    const ticket = await this.dataSource.transaction(async (manager) => {
      const ticketRepo = manager.getRepository(Ticket);
      const found = await ticketRepo.findOne({ where: { id: ticketId } });
      if (!found) {
        throw new NotFoundException(`Ticket ${ticketId} not found`);
      }
      if (found.status === TicketStatus.CANCELLED || found.status === TicketStatus.REFUNDED) {
        return found;
      }
      found.status = options.reason === 'refunded' ? TicketStatus.REFUNDED : TicketStatus.CANCELLED;
      await ticketRepo.save(found);
      if (found.qrJti) {
        await this.qrService.revoke(found.qrJti).catch(() => undefined);
      }
      return found;
    });

    this.logger.log(
      `Ticket ${ticketId} -> ${ticket.status} by actor=${options.actorUserId ?? 'system'}`,
    );

    // Best-effort: invite the next waitlist member.
    if (this.waitlistNotifier) {
      void this.freedSectorName(ticket)
        .then((sectorName) => this.waitlistNotifier?.notifyNextInLine(ticket.matchId, sectorName))
        .catch((error: unknown) => {
          this.logger.error(
            `notifyNextInLine after cancel(${ticketId}) failed: ${(error as Error).message}`,
          );
        });
    }

    return ticket;
  }
}
