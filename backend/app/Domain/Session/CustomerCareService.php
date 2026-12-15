<?php

declare(strict_types=1);

namespace App\Domain\Session;

use App\Domain\Audit\AuditService;
use App\Domain\Audit\EventType;
use App\Domain\Auth\GuestPrincipal;
use App\Domain\Support\ApiException;
use App\Domain\Support\Clock;
use App\Domain\Support\Ids;
use CodeIgniter\Database\BaseConnection;
use Config\Remote as RemoteConfig;

/**
 * AICOUNTLY customer care, connecting from flow.aicountly.org (owner's rule, 15 Dec 2026).
 *
 * A code from Remote's Support menu is for customer care and nobody else, and customer care works from
 * Flow: anybody with access to Flow may connect to a customer's code, and no other AICOUNTLY Remote user
 * may (`JoinService::joinByCode` refuses them). Flow's server calls this — never a browser — with its own
 * key (`FlowServiceKeyFilter`), so Flow is the only thing that decides who customer care is.
 *
 *   join   an agent asks to join a customer's code. They have no Remote account: they take part as a
 *          CUSTOMER_CARE participant with a guest credential Flow hands to the agent's browser, and the
 *          person at the computer admits them — and allows control — exactly as for anybody else.
 *   share  "Help someone": an agent shows the customer their own screen. They get a code in Remote as
 *          usual; Flow marks it as customer care's, and only then may a customer join it by code.
 */
final class CustomerCareService
{
    /** What a session customer care opened records as its source. */
    public const SOURCE = 'FLOW';

    public function __construct(
        private readonly BaseConnection $db,
        private readonly SessionService $sessions,
        private readonly ParticipantService $participants,
        private readonly AuditService $audit,
        private readonly RemoteConfig $config,
    ) {
    }

    /**
     * An agent asks to join a customer's Support code.
     *
     * @param  array{name: string, email: ?string, reference: ?string, ip: ?string, userAgent: ?string} $agent
     * @return array{session: array<string, mixed>, participant: array<string, mixed>, guestToken: string, roomUrl: string}
     */
    public function join(string $rawCode, array $agent): array
    {
        $session = $this->liveByCode($rawCode);

        if ((string) ($session['source_product'] ?? '') === self::SOURCE) {
            throw ApiException::badRequest(
                'CUSTOMER_CARE_OWN_SCREEN',
                'That code is AICOUNTLY customer care’s own screen. Ask the customer for the code in their Support menu.',
            );
        }

        $name = trim(preg_replace('/\s+/u', ' ', $agent['name']) ?? '');
        $displayName = mb_substr('AICOUNTLY customer care · ' . ($name !== '' ? $name : 'Agent'), 0, 120);

        $participant = $this->participants->requestJoin(
            $session,
            null,
            $displayName,
            ParticipantService::ROLE_CUSTOMER_CARE,
            null,
            $agent['email'],
            $agent['userAgent'],
            $agent['ip'],
        );

        $this->audit->record(
            $session,
            EventType::CUSTOMER_CARE_JOIN_REQUESTED,
            null,
            'GUEST',
            (int) $participant['id'],
            (string) $participant['uuid'],
            array_filter(['agentReference' => $agent['reference'], 'via' => 'flow.aicountly.org']),
        );

        $session = $this->promoteToJoinRequested($session);

        // The credential expires with the session, never after it.
        $expiresAt  = strtotime((string) $session['expires_at']) ?: time() + 3600;
        // As `/join/redeem` hands it out: the prefix is how the API tells a guest credential apart.
        $guestToken = 'guest.' . GuestPrincipal::issue(
            $this->config,
            (string) $participant['uuid'],
            (string) $session['uuid'],
            (string) $participant['display_name'],
            $expiresAt,
        );

        return [
            'session'     => $session,
            'participant' => $participant,
            'guestToken'  => $guestToken,
            // A fragment never reaches a server or its logs; the room takes it out of the address at once.
            'roomUrl'     => rtrim($this->config->appUrl, '/') . '/room/' . $session['uuid'] . '#cc=' . rawurlencode($guestToken),
        ];
    }

    /**
     * "Help someone": open an agent's own code to the customer.
     *
     * @return array<string, mixed> the session
     */
    public function share(string $rawCode, ?string $reference): array
    {
        $session = $this->liveByCode($rawCode);

        if ((string) ($session['source_product'] ?? '') !== self::SOURCE) {
            $this->db->table('remote_sessions')->where('id', (int) $session['id'])->update([
                'source_product' => self::SOURCE,
                'updated_at'     => Clock::now(),
            ]);

            $this->audit->record(
                $session,
                EventType::CUSTOMER_CARE_SCREEN_OPENED,
                null,
                'SYSTEM',
                null,
                null,
                array_filter(['agentReference' => $reference, 'via' => 'flow.aicountly.org']),
            );
        }

        return $this->sessions->findByUuidOrFail((string) $session['uuid']);
    }

    /** @return array<string, mixed> */
    private function liveByCode(string $rawCode): array
    {
        $code = Ids::normaliseJoinCode($rawCode);

        if (strlen($code) !== $this->config->joinCodeLength) {
            throw ApiException::badRequest('JOIN_CODE_INVALID', 'That session code does not look right. Check the digits and try again.');
        }

        $row = $this->db->table('remote_sessions')->select('uuid')->where('session_code', $code)->get()->getRowArray();
        $session = $row === null ? null : $this->sessions->findByUuid((string) $row['uuid']);

        if ($session === null || ! SessionStatus::isLive((string) $session['status'])) {
            throw ApiException::notFound('That session code is not valid. It may have expired.');
        }

        return $session;
    }

    /**
     * WAITING → JOIN_REQUESTED, so the person at the computer sees somebody is asking. As `JoinService`.
     *
     * @param  array<string, mixed> $session
     * @return array<string, mixed>
     */
    private function promoteToJoinRequested(array $session): array
    {
        if (in_array((string) $session['status'], [SessionStatus::CREATED, SessionStatus::WAITING], true)) {
            return $this->sessions->transition($session, SessionStatus::JOIN_REQUESTED);
        }

        return $session;
    }
}
