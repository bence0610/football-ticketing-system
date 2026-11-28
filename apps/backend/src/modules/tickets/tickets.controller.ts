import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags, ApiTooManyRequestsResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { UserRole } from '../../database/entities';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { RateLimit, RateLimitGuard } from '../../common/rate-limit/rate-limit.guard';
import { TicketsService } from './tickets.service';
import { ScanByCodeDto, ScanTicketDto, TicketScanResponseDto } from './dto/scan-ticket.dto';
import { TicketResponseDto, TicketQrResponseDto } from './dto/ticket-response.dto';
import { Sector, Ticket } from '../../database/entities';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';

interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

function extractUserId(req: AuthenticatedRequest): string {
  const userId = req.user?.id;
  if (!userId) {
    throw new Error('Authenticated user id missing from request');
  }
  return userId;
}

function ticketToDto(ticket: Ticket, sectors: ReadonlyMap<string, Sector>): TicketResponseDto {
  if (!ticket.match || !ticket.seat) {
    throw new Error(`Ticket ${ticket.id} missing required relations`);
  }
  return {
    id: ticket.id,
    status: ticket.status,
    source: ticket.source,
    pricePaid: ticket.pricePaid,
    currency: ticket.currency,
    match: {
      id: ticket.match.id,
      homeTeam: ticket.match.homeTeam,
      awayTeam: ticket.match.awayTeam,
      venue: ticket.match.venue,
      kickoffAt: ticket.match.kickoffAt.toISOString(),
    },
    seat: {
      id: ticket.seat.id,
      section: ticket.seat.section,
      sectorName: sectors.get(ticket.seat.section)?.name ?? ticket.seat.section,
      gate: sectors.get(ticket.seat.section)?.gate ?? null,
      row: ticket.seat.row,
      number: ticket.seat.number,
      category: ticket.seat.category,
    },
    scannedAt: ticket.scannedAt?.toISOString(),
    expiredAt: ticket.expiredAt?.toISOString(),
    usedAt: ticket.usedAt?.toISOString(),
  };
}

@ApiTags('Tickets')
@Controller('tickets')
export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  @Get('count')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOkResponse({ description: 'Total ticket count (admin only: it discloses sales volume)' })
  async count(): Promise<{ total: number }> {
    const total = await this.ticketsService.count();
    return { total };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOkResponse({ type: [TicketResponseDto] })
  async listMine(@Req() req: AuthenticatedRequest): Promise<TicketResponseDto[]> {
    const userId = extractUserId(req);
    const [tickets, sectors] = await Promise.all([
      this.ticketsService.findForUser(userId),
      this.ticketsService.sectorsByCode(),
    ]);
    return tickets.map((t) => ticketToDto(t, sectors));
  }

  @Get(':id/qr')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOkResponse({ type: TicketQrResponseDto })
  async getQr(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<TicketQrResponseDto> {
    const userId = extractUserId(req);
    const { dataUrl, token } = await this.ticketsService.getQrForOwner(id, userId);
    return { ticketId: id, dataUrl, token };
  }

  /** Manual entry: same checks and verdicts as the QR scan, found by the short code under the QR. */
  @Post('scan-by-code')
  @UseGuards(JwtAuthGuard, RolesGuard, RateLimitGuard)
  @RateLimit({ scope: 'tickets:scan-by-code', limit: 30, windowSeconds: 60, by: 'user' })
  @Roles(UserRole.GATE, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiTooManyRequestsResponse({ description: 'rate_limited' })
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: TicketScanResponseDto })
  async scanByCode(
    @Body() body: ScanByCodeDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<TicketScanResponseDto> {
    return this.ticketsService.scanTicketByShortCode(body.matchId, body.code, req.user?.id);
  }

  @Patch(':id/scan')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.GATE, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiBearerAuth()
  @ApiOkResponse({ type: TicketScanResponseDto })
  async scan(
    @Param('id') id: string,
    @Body() body: ScanTicketDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<TicketScanResponseDto> {
    const scannedByUserId = req.user?.id;
    return this.ticketsService.scanTicket(id, {
      token: body.token,
      scannedByUserId,
    });
  }
}
