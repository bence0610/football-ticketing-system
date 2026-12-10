import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed, fakeAsync, flush, tick } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { Observable, of, throwError } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { TicketScanResponse } from '../../core/models/ticket.models';
import { MatchResource, MatchesService } from '../../core/services/matches.service';
import { TicketsService } from '../../core/services/tickets.service';
import { CameraError, CameraFailure, GateCamera } from './gate-camera.service';
import { GateFeedback } from './gate-feedback.service';
import { GatePageComponent, currentMatch } from './gate.page';

const b64url = (o: unknown): string =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const TOKEN = `h.${b64url({ sub: 'ticket-1' })}.s`;

const SEAT = {
  id: 's',
  section: 'B',
  sectorName: 'B szektor',
  gate: 3,
  row: '5',
  number: 12,
  category: 'standard',
};
const MATCH = {
  id: 'm1',
  homeTeam: 'Kecskeméti TE',
  awayTeam: 'Újpest FC',
  venue: 'Széktói',
  kickoffAt: new Date(Date.now() + 3600_000).toISOString(),
};
const ADMITTED: TicketScanResponse = {
  success: true,
  result: 'ok',
  ticketId: 'ticket-1',
  holderName: 'Nagy Kata',
  source: 'season_pass',
  seat: SEAT,
  match: MATCH,
};
const USED: TicketScanResponse = {
  success: false,
  result: 'already_used',
  ticketId: 'ticket-1',
  scannedAt: new Date().toISOString(),
  holderName: 'Nagy Kata',
  seat: SEAT,
  match: MATCH,
};

class FakeFeedback {
  played: boolean[] = [];
  needsTap = () => false;
  prime = jasmine.createSpy('prime');
  play(admitted: boolean): void {
    this.played.push(admitted);
  }
}

describe('GatePageComponent', () => {
  let fixture: ComponentFixture<GatePageComponent>;
  let onFrame: (code: string | null) => void;
  let stopped: boolean;
  let cameraFailure: CameraFailure | null;
  let scan: jasmine.Spy<(id: string, token: string) => Observable<TicketScanResponse>>;
  let scanByCode: jasmine.Spy<(matchId: string, code: string) => Observable<TicketScanResponse>>;
  let feedback: FakeFeedback;
  let cameraStarts: number;
  let logout: jasmine.Spy;

  const el = (): HTMLElement => fixture.nativeElement;
  const q = (sel: string): HTMLElement | null => el().querySelector(sel);
  const button = (label: string): HTMLButtonElement | undefined =>
    Array.from(el().querySelectorAll('button')).find((b) => b.textContent?.trim() === label);

  function create(matches: MatchResource[] = []): void {
    TestBed.configureTestingModule({
      imports: [GatePageComponent],
      providers: [
        provideNoopAnimations(),
        { provide: AuthService, useValue: { logout } },
        { provide: TicketsService, useValue: { scan, scanByCode } },
        { provide: MatchesService, useValue: { list: () => of(matches) } },
        { provide: GateFeedback, useValue: feedback },
        {
          provide: GateCamera,
          useValue: {
            start: async (_v: HTMLVideoElement, cb: (c: string | null) => void) => {
              cameraStarts++;
              if (cameraFailure) throw new CameraError(cameraFailure);
              onFrame = cb;
              return { stop: () => (stopped = true) };
            },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(GatePageComponent);
    fixture.detectChanges();
  }

  /** Lets the async camera start settle and re-renders. */
  async function settle(): Promise<void> {
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    stopped = false;
    cameraFailure = null;
    cameraStarts = 0;
    logout = jasmine.createSpy('logout').and.returnValue(of(undefined));
    feedback = new FakeFeedback();
    scan = jasmine.createSpy('scan').and.returnValue(of(ADMITTED));
    scanByCode = jasmine.createSpy('scanByCode').and.returnValue(of(ADMITTED));
    sessionStorage.removeItem('kte.gate.admitted');
  });

  afterEach(() => window.dispatchEvent(new Event('online')));

  describe('scanning screen', () => {
    it('shows the live dot, the running count and the camera caption, with one way to manual entry', async () => {
      create([{ ...MATCH, status: 'on_sale' } as unknown as MatchResource]);
      await settle();
      expect(q('[data-testid="live"]')?.textContent).toContain('Beléptetés');
      expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('0');
      expect(el().textContent).toContain('Tartsd a QR-kódot a keretbe');
      expect(q('[data-testid="fixture"]')?.textContent).toContain('Kecskeméti TE – Újpest FC');
      expect(button('Kézi bevitel')).toBeDefined();
      expect(q('.frame')).not.toBeNull();
    });

    it('has no header, navigation, profile link or chat bubble of its own', async () => {
      create();
      await settle();
      expect(q('header.kte-shell__toolbar, kte-chatbot-widget, nav, a[href]')).toBeNull();
    });

    it('has a logout button: the only way out for a steward', async () => {
      create();
      await settle();
      q('[data-testid="gate-logout"]')!.click();
      expect(logout).toHaveBeenCalled();
    });

    it('asks for the camera only when the page is created', async () => {
      expect(cameraStarts).toBe(0);
      create();
      await settle();
      expect(cameraStarts).toBe(1);
    });

    it('releases the camera when the page is left', async () => {
      create();
      await settle();
      fixture.destroy();
      expect(stopped).toBeTrue();
    });
  });

  describe('camera refused or missing', () => {
    for (const reason of ['denied', 'unavailable', 'insecure'] as const) {
      it(`${reason}: says so and the page stays usable through manual entry`, async () => {
        cameraFailure = reason;
        create();
        await settle();
        expect(q('[data-testid="camera-notice"]')).not.toBeNull();
        button('Kézi bevitel')!.click();
        fixture.detectChanges();
        expect(q('textarea[aria-label="Jegy kódja"]')).not.toBeNull();
        expect(button('Ellenőrzés')).toBeDefined();
      });
    }
  });

  describe('a scan', () => {
    it('admits: shows the seat, the holder (not the buyer), the ticket type and plays the admitted sound', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick();
      fixture.detectChanges();

      expect(scan).toHaveBeenCalledOnceWith('ticket-1', TOKEN);
      expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
      expect(q('[data-testid="verdict-title"]')?.textContent).toBe('BELÉPHET');
      expect(el().textContent).toContain('B szektor · 5. sor · 12. szék');
      expect(q('[data-testid="gate-holder"]')?.textContent).toBe('Nagy Kata');
      expect(el().textContent).toContain('Bérlet');
      expect(feedback.played).toEqual([true]);
      expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('1');
      flush();
    }));

    describe('the gate number', () => {
      beforeEach(() => localStorage.removeItem('kte.gate.my-gate'));
      afterEach(() => localStorage.removeItem('kte.gate.my-gate'));

      function scanOnce(): void {
        onFrame(TOKEN);
        tick();
        fixture.detectChanges();
      }

      it('offers the four gates and remembers the one chosen', fakeAsync(() => {
        create();
        tick();
        fixture.detectChanges();
        expect(el().querySelectorAll('[data-testid^="gate-pick-"]').length).toBe(4);
        (q('[data-testid="gate-pick-2"]') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(q('[data-testid="gate-pick-2"]')?.getAttribute('aria-pressed')).toBe('true');
        expect(localStorage.getItem('kte.gate.my-gate')).toBe('2');
        // tapping it again clears the choice
        (q('[data-testid="gate-pick-2"]') as HTMLButtonElement).click();
        fixture.detectChanges();
        expect(localStorage.getItem('kte.gate.my-gate')).toBeNull();
        flush();
      }));

      it('shows the ticket gate, and no advisory when no gate has been chosen', fakeAsync(() => {
        create();
        tick();
        fixture.detectChanges();
        scanOnce();
        expect(q('[data-testid="verdict-gate"]')?.textContent).toContain('3-as kapu');
        expect(q('[data-testid="gate-advisory"]')).toBeNull();
        flush();
      }));

      it('shows no advisory when the ticket is at the steward own gate', fakeAsync(() => {
        localStorage.setItem('kte.gate.my-gate', '3');
        create();
        tick();
        fixture.detectChanges();
        scanOnce();
        expect(q('[data-testid="verdict-title"]')?.textContent).toBe('BELÉPHET');
        expect(q('[data-testid="gate-advisory"]')).toBeNull();
        flush();
      }));

      it('at another gate: an amber note, and the holder is STILL admitted', fakeAsync(() => {
        localStorage.setItem('kte.gate.my-gate', '1');
        create();
        tick();
        fixture.detectChanges();
        scanOnce();

        // the verdict is exactly what it was: admitted, green, the admitted sound, counted
        expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
        expect(q('[data-testid="verdict-title"]')?.textContent).toBe('BELÉPHET');
        expect(q('[data-testid="verdict-admitted"]')?.className).toContain('verdict--ok');
        expect(feedback.played).toEqual([true]);
        expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('1');
        // ...and next to it, the advisory
        expect(q('[data-testid="gate-advisory"]')?.textContent?.trim()).toBe(
          'Ez a jegy a 3-as kapuhoz tartozik.',
        );
        flush();
      }));

      it('says nothing about gates for a ticket whose sector has no gate on record', fakeAsync(() => {
        localStorage.setItem('kte.gate.my-gate', '1');
        scan.and.returnValue(of({ ...ADMITTED, seat: { ...SEAT, gate: null } }));
        create();
        tick();
        fixture.detectChanges();
        scanOnce();
        expect(q('[data-testid="verdict-gate"]')).toBeNull();
        expect(q('[data-testid="gate-advisory"]')).toBeNull();
        expect(q('[data-testid="verdict-title"]')?.textContent).toBe('BELÉPHET');
        flush();
      }));
    });

    it('already used: amber verdict with when, the seat, and the instruction to the service desk', fakeAsync(() => {
      scan.and.returnValue(of(USED));
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick();
      fixture.detectChanges();

      expect(q('[data-testid="verdict-used"]')?.className).toContain('verdict--warn');
      expect(q('[data-testid="scanned-when"]')?.textContent).toMatch(/Beolvasva: ma \d{2}:\d{2}/);
      expect(el().textContent).toContain('B szektor · 5. sor · 12. szék');
      expect(q('[data-testid="verdict-instruction"]')?.textContent).toContain('ügyfélszolgálati pult');
      expect(feedback.played).toEqual([false]);
      expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('0');
      flush();
    }));

    it('invalid code is red and never looks like already-used', fakeAsync(() => {
      scan.and.returnValue(of({ success: false, result: 'invalid', message: 'invalid_signature' }));
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick();
      fixture.detectChanges();

      const used = 'verdict--warn';
      const verdict = q('[data-testid="verdict-invalid"]');
      expect(verdict?.className).toContain('verdict--bad');
      expect(verdict?.className).not.toContain(used);
      expect(q('[data-testid="verdict-title"]')?.textContent).toBe('ÉRVÉNYTELEN KÓD');
      expect(feedback.played).toEqual([false]);
      flush();
    }));

    it('a code that is not a ticket at all is refused without asking the server', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      onFrame('https://example.com/poster');
      tick();
      fixture.detectChanges();
      expect(scan).not.toHaveBeenCalled();
      expect(q('[data-testid="verdict-invalid"]')).not.toBeNull();
      flush();
    }));

    it('reads a code that stays in view only once', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      onFrame(TOKEN);
      onFrame(TOKEN);
      tick();
      expect(scan).toHaveBeenCalledTimes(1);
      flush();
    }));

    it('ignores a press on "Következő" for a moment so a stray tap cannot skip the verdict', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick(10);
      fixture.detectChanges();
      button('Következő')!.click();
      fixture.detectChanges();
      expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
      tick(500);
      button('Következő')!.click();
      fixture.detectChanges();
      expect(q('[role="alert"]')).toBeNull();
      flush();
    }));

    it('"Következő" returns to scanning and keeps the camera running', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick(500);
      fixture.detectChanges();
      button('Következő')!.click();
      fixture.detectChanges();
      expect(q('[role="alert"]')).toBeNull();
      expect(stopped).toBeFalse();
      expect(cameraStarts).toBe(1);
      flush();
    }));
  });

  describe('no network: refuse, never queue', () => {
    it('offline before the scan: refuses at once, without sending anything', fakeAsync(() => {
      create();
      tick();
      fixture.detectChanges();
      window.dispatchEvent(new Event('offline'));
      fixture.detectChanges();
      expect(q('[data-testid="offline-notice"]')).not.toBeNull();
      expect(q('[data-testid="live"]')?.textContent).toContain('Nincs hálózat');

      onFrame(TOKEN);
      tick();
      fixture.detectChanges();
      expect(scan).not.toHaveBeenCalled();
      expect(q('[data-testid="verdict-offline"]')).not.toBeNull();
      expect(q('[data-testid="verdict-title"]')?.textContent).toBe('NINCS HÁLÓZAT');
      expect(q('[data-testid="verdict-instruction"]')?.textContent).toContain('nem léphet be');
      expect(feedback.played).toEqual([false]);
      expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('0');
      flush();
    }));

    it('the request failing with no connection refuses, and "Újra" checks the same code again', fakeAsync(() => {
      scan.and.returnValues(
        throwError(() => new HttpErrorResponse({ status: 0 })),
        of(ADMITTED),
      );
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick(500);
      fixture.detectChanges();
      expect(q('[data-testid="verdict-offline"]')).not.toBeNull();
      expect(q('[data-testid="admitted-count"] strong')?.textContent).toBe('0');

      button('Újra')!.click();
      tick(500);
      fixture.detectChanges();
      expect(scan).toHaveBeenCalledTimes(2);
      expect(scan.calls.argsFor(1)).toEqual(['ticket-1', TOKEN]);
      expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
      flush();
    }));

    it('a server error refuses too, and offers a retry', fakeAsync(() => {
      scan.and.returnValue(throwError(() => new HttpErrorResponse({ status: 503 })));
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick(500);
      fixture.detectChanges();
      expect(q('[data-testid="verdict-server"]')).not.toBeNull();
      expect(button('Újra')).toBeDefined();
      flush();
    }));

    it('a missing gate permission is not shown as a bad ticket', fakeAsync(() => {
      scan.and.returnValue(throwError(() => new HttpErrorResponse({ status: 403 })));
      create();
      tick();
      fixture.detectChanges();
      onFrame(TOKEN);
      tick(500);
      fixture.detectChanges();
      expect(q('[data-testid="verdict-denied"]')).not.toBeNull();
      expect(q('[data-testid="verdict-invalid"]')).toBeNull();
      flush();
    }));
  });

  describe('manual entry', () => {
    async function openManual(): Promise<void> {
      create();
      await settle();
      button('Kézi bevitel')!.click();
      fixture.detectChanges();
    }
    function type(text: string): void {
      const field = q('textarea') as HTMLTextAreaElement;
      field.value = text;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    }

    it('asks for the short code under the ticket and offers Vissza and Ellenőrzés', async () => {
      await openManual();
      expect(button('Vissza')).toBeDefined();
      expect(button('Ellenőrzés')).toBeDefined();
      expect(button('Ellenőrzés')!.disabled).toBeTrue();
      expect(el().textContent).toContain('Írd be a jegy alatti rövid kódot');
      expect(q('.keypad, [data-key]')).toBeNull();
    });

    it('stops the camera while typing and starts it again on Vissza', async () => {
      await openManual();
      expect(stopped).toBeTrue();
      button('Vissza')!.click();
      await settle();
      expect(cameraStarts).toBe(2);
    });

    it('points at the mistake for text that is neither a short code nor a token, without sending it', async () => {
      await openManual();
      type('1234-56');
      button('Ellenőrzés')!.click();
      fixture.detectChanges();
      expect(q('[data-testid="manual-error"]')).not.toBeNull();
      expect(scan).not.toHaveBeenCalled();
      expect(scanByCode).not.toHaveBeenCalled();
    });

    describe('short code', () => {
      async function openManualWithMatch(): Promise<void> {
        create([{ ...MATCH, status: 'on_sale' } as unknown as MatchResource]);
        await settle();
        button('Kézi bevitel')!.click();
        fixture.detectChanges();
      }

      it('is redeemed against the gate’s current match, normalised to XXXX-XXXX upper case', async () => {
        await openManualWithMatch();
        type('  68e404a1 ');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(scanByCode).toHaveBeenCalledOnceWith('m1', '68E4-04A1');
        expect(scan).not.toHaveBeenCalled();
        expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
      });

      it('shows the already-used verdict like a scan does', async () => {
        scanByCode.and.returnValue(of({ success: false, result: 'already_used', seat: SEAT, match: MATCH }));
        await openManualWithMatch();
        type('68E4-04A1');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(q('[data-testid="verdict-used"]')).not.toBeNull();
      });

      it('says when no ticket has the code', async () => {
        scanByCode.and.returnValue(of({ success: false, result: 'invalid', message: 'code_not_found' }));
        await openManualWithMatch();
        type('68E4-04A1');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(q('[data-testid="verdict-instruction"]')?.textContent).toContain('nincs ilyen kódú jegy');
      });

      it('says so when several tickets have the code', async () => {
        scanByCode.and.returnValue(of({ success: false, result: 'invalid', message: 'code_ambiguous' }));
        await openManualWithMatch();
        type('68E4-04A1');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(q('[data-testid="verdict-instruction"]')?.textContent).toContain('több jegyhez is tartozik');
      });

      it('cannot be redeemed without a current match, and says why', async () => {
        await openManual();
        type('68E4-04A1');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(q('[data-testid="manual-error"]')?.textContent).toContain('QR-kódot');
        expect(scanByCode).not.toHaveBeenCalled();
      });

      it('"Újra" after a network failure runs the same code check again', async () => {
        scanByCode.and.returnValues(
          throwError(() => new HttpErrorResponse({ status: 0 })),
          of(ADMITTED),
        );
        await openManualWithMatch();
        type('68E4-04A1');
        button('Ellenőrzés')!.click();
        fixture.detectChanges();
        expect(q('[data-testid="verdict-offline"]')).not.toBeNull();
        await new Promise((r) => setTimeout(r, 500));
        button('Újra')!.click();
        fixture.detectChanges();
        expect(scanByCode).toHaveBeenCalledTimes(2);
        expect(scanByCode.calls.argsFor(1)).toEqual(['m1', '68E4-04A1']);
      });
    });

    it('checks a pasted token', async () => {
      await openManual();
      type(`  ${TOKEN}\n`);
      button('Ellenőrzés')!.click();
      fixture.detectChanges();
      expect(scan).toHaveBeenCalledOnceWith('ticket-1', TOKEN);
      expect(q('[data-testid="verdict-admitted"]')).not.toBeNull();
    });
  });

  describe('currentMatch', () => {
    const now = Date.parse('2026-11-09T12:00:00Z');
    const m = (id: string, kickoffAt: string, status = 'on_sale', isHome = true): MatchResource =>
      ({ id, kickoffAt, status, isHome }) as unknown as MatchResource;

    it('picks the earliest match that has not finished', () => {
      const picked = currentMatch(
        [m('late', '2026-11-20T18:00:00Z'), m('soon', '2026-11-09T18:00:00Z'), m('gone', '2026-11-01T18:00:00Z')],
        now,
      );
      expect(picked?.id).toBe('soon');
    });
    it('keeps a match that kicked off a little while ago', () => {
      expect(currentMatch([m('on', '2026-11-09T10:00:00Z')], now)?.id).toBe('on');
    });
    it('skips an earlier away match and picks the next home match', () => {
      const picked = currentMatch(
        [m('away', '2026-11-09T18:00:00Z', 'on_sale', false), m('home', '2026-11-15T18:00:00Z')],
        now,
      );
      expect(picked?.id).toBe('home');
    });
    it('returns null when only away matches are in the window', () => {
      expect(currentMatch([m('a1', '2026-11-10T18:00:00Z', 'on_sale', false)], now)).toBeNull();
    });
    it('skips cancelled and finished matches, and returns null for none', () => {
      expect(currentMatch([m('x', '2026-11-10T18:00:00Z', 'cancelled')], now)).toBeNull();
      expect(currentMatch([], now)).toBeNull();
    });
  });
});
