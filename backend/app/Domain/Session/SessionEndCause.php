<?php

declare(strict_types=1);

namespace App\Domain\Session;

use App\Domain\Audit\EventType;
use App\Domain\Support\Clock;
use CodeIgniter\Database\BaseConnection;

/**
 * How a session ended: the machine code written to `remote_sessions.end_cause`
 * when it ends, and the plain-language outcome the history shows for it.
 *
 * Two questions, kept apart. `end_reason` (older) says what closed the session:
 * somebody pressed End, a request was declined, the time ran out. `end_cause`
 * says whether that was a normal finish or a fault — which needs what the
 * server knew at that moment (was anybody's connection reported interrupted,
 * had anybody stopped answering), and that is gone a moment later, because
 * closing a session marks everybody in it as having left.
 *
 * Nothing here guesses. A row that ended before `end_cause` existed is read
 * from its `end_reason`, which is a fact; where that says nothing either, the
 * outcome is "Ended (cause not recorded)".
 */
final class SessionEndCause
{
    // ---- `remote_sessions.end_cause` ---------------------------------------
    /** Somebody in the session pressed End; `ended_by_user_id` says who. */
    public const ENDED_BY_USER = 'ENDED_BY_USER';
    /** The connection was interrupted, or somebody stopped answering, and had not come back when it ended. */
    public const CONNECTION_LOST = 'CONNECTION_LOST';
    /** A client ended it because something failed, and said so. Also every session in status FAILED. */
    public const ERROR = 'ERROR';
    /** The session reached its time limit (`expires_at`). */
    public const TIME_LIMIT = 'TIME_LIMIT';
    /** The computer declined a request by Remote ID. */
    public const REQUEST_DECLINED = 'REQUEST_DECLINED';
    /** Nobody at the computer answered a request by Remote ID before it expired. */
    public const REQUEST_EXPIRED = 'REQUEST_EXPIRED';
    /** The person who sent a request by Remote ID withdrew it. */
    public const REQUEST_CANCELLED = 'REQUEST_CANCELLED';
    /** The computer's owner pressed "Stop all incoming access". */
    public const STOPPED_BY_OWNER = 'STOPPED_BY_OWNER';
    /** The computer was removed from AICOUNTLY Remote, or signed out, while the session ran. */
    public const COMPUTER_REMOVED = 'COMPUTER_REMOVED';
    /** The support request the session belonged to was cancelled. */
    public const SUPPORT_CANCELLED = 'SUPPORT_CANCELLED';

    // ---- outcome codes, as the API returns them (`outcome.code`) -----------
    public const OUTCOME_IN_PROGRESS    = 'IN_PROGRESS';
    public const OUTCOME_ENDED_BY_YOU   = 'ENDED_BY_YOU';
    public const OUTCOME_ENDED_BY_OTHER = 'ENDED_BY_OTHER';
    public const OUTCOME_NOT_RECORDED   = 'NOT_RECORDED';

    /** A browser reports its presence every 20 seconds; six missed in a row is not a slow network. */
    public const SILENT_AFTER_SECONDS = 120;

    /** `end_reason` values whose cause is the reason itself: nothing more needs to have been recorded. */
    private const CAUSE_OF_REASON = [
        'ENDED_BY_USER'           => self::ENDED_BY_USER,
        'EXPIRED'                 => self::TIME_LIMIT,
        'REQUEST_DECLINED'        => self::REQUEST_DECLINED,
        'REQUEST_EXPIRED'         => self::REQUEST_EXPIRED,
        'REQUEST_CANCELLED'       => self::REQUEST_CANCELLED,
        'INCOMING_ACCESS_STOPPED' => self::STOPPED_BY_OWNER,
        'DEVICE_REVOKED'          => self::COMPUTER_REMOVED,
        'SUPPORT_CANCELLED'       => self::SUPPORT_CANCELLED,
        'CONNECTION_LOST'         => self::CONNECTION_LOST,
        'ERROR'                   => self::ERROR,
    ];

    /** Outcome labels by cause. ENDED_BY_USER depends on who is reading and is worded in {@see outcome()}. */
    private const LABELS = [
        self::CONNECTION_LOST   => 'Connection dropped',
        self::ERROR             => 'Ended by an error',
        self::TIME_LIMIT        => 'Reached its time limit',
        self::REQUEST_DECLINED  => 'Declined',
        self::REQUEST_EXPIRED   => 'Not answered (request expired)',
        self::REQUEST_CANCELLED => 'Request withdrawn',
        self::STOPPED_BY_OWNER  => 'Stopped by the computer’s owner',
        self::COMPUTER_REMOVED  => 'Ended because the computer was removed',
        self::SUPPORT_CANCELLED => 'Support request cancelled',
    ];

    /** The causes that are a fault, not somebody's decision. */
    private const FAULTS = [self::CONNECTION_LOST, self::ERROR];

    /**
     * The cause a known `end_reason` stands for, or null for one this class has never heard of.
     */
    public static function ofReason(?string $reason): ?string
    {
        return $reason === null ? null : (self::CAUSE_OF_REASON[$reason] ?? null);
    }

    /**
     * The cause to record for a session a person is ending now (`POST /sessions/{uuid}/end`).
     *
     * A client may say the end is a fault (`reason` CONNECTION_LOST or ERROR, with a `detail`); anything else a
     * client sends is still somebody ending it. Then the server's own record is consulted: an End pressed while
     * a connection in the session was down is recorded as the connection having been lost, with what was
     * known about it, and `ended_by_user_id` still says who pressed End.
     *
     * Call it before the session is closed: closing marks everybody as having left.
     *
     * @param  array<string, mixed> $session
     * @return array{cause: string, detail: ?string}
     */
    public static function forEnd(BaseConnection $db, array $session, string $reason, ?string $detail): array
    {
        $cause  = self::ofReason($reason) ?? self::ENDED_BY_USER;
        $detail = self::cleanDetail($detail);

        if ($cause === self::ENDED_BY_USER) {
            $fault = self::connectionFault($db, $session, time());
            if ($fault !== null) {
                return ['cause' => self::CONNECTION_LOST, 'detail' => $fault];
            }
        }

        return ['cause' => $cause, 'detail' => $detail];
    }

    /**
     * The cause to record for a session that has run out of time.
     *
     * A session nobody ended, in which a connection was down or somebody had gone silent well before the limit,
     * did not simply reach its limit: it dropped, and then nobody was there to end it.
     *
     * @param  array<string, mixed> $session
     * @return array{cause: string, detail: ?string}
     */
    public static function forExpiry(BaseConnection $db, array $session): array
    {
        $expiresAt = strtotime((string) ($session['expires_at'] ?? ''));
        $fault     = self::connectionFault($db, $session, $expiresAt === false ? time() : min(time(), $expiresAt));

        return $fault !== null
            ? ['cause' => self::CONNECTION_LOST, 'detail' => $fault . ' Nobody ended the session, and it then reached its time limit.']
            : ['cause' => self::TIME_LIMIT, 'detail' => null];
    }

    /**
     * What is known to be wrong with the session's connections at `$asOf`, as a sentence, or null.
     *
     * Only a session that actually connected (`started_at`), and only the people in it right now. Two facts
     * count: a browser that reported its own connection interrupted and has not reported it restored; and a
     * browser that was in the session and has not been heard from for {@see SILENT_AFTER_SECONDS} — it sends its
     * presence every 20 seconds for as long as its page is open, and leaving is reported separately.
     *
     * @param array<string, mixed> $session
     */
    public static function connectionFault(BaseConnection $db, array $session, int $asOf): ?string
    {
        if (($session['started_at'] ?? null) === null) {
            return null;
        }

        $rows = $db->table('remote_participants')
            ->select('id, display_name, user_id, device_id, client_type, connection_state, last_seen_at')
            ->where('session_id', (int) $session['id'])
            ->where('status', 'JOINED')
            ->orderBy('id', 'ASC')
            ->get()
            ->getResultArray();

        foreach ($rows as $row) {
            if ((string) $row['connection_state'] !== 'INTERRUPTED') {
                continue;
            }

            $event = $db->table('remote_session_events')
                ->selectMax('occurred_at', 'at')
                ->where('session_id', (int) $session['id'])
                ->where('participant_id', (int) $row['id'])
                ->where('event_type', EventType::CONNECTION_INTERRUPTED)
                ->get()
                ->getRowArray();

            return sprintf(
                'The connection was interrupted (reported by %s at %s) and had not come back when the session ended.',
                self::nameOf($row),
                self::moment($event['at'] ?? $row['last_seen_at']),
            );
        }

        foreach ($rows as $row) {
            if ((string) $row['client_type'] !== 'BROWSER' || $row['device_id'] !== null || $row['last_seen_at'] === null) {
                continue;
            }

            $lastSeen = strtotime((string) $row['last_seen_at']);
            if ($lastSeen !== false && $lastSeen < $asOf - self::SILENT_AFTER_SECONDS) {
                return sprintf(
                    '%s stopped responding without leaving: last heard from at %s.',
                    self::nameOf($row),
                    self::moment($row['last_seen_at']),
                );
            }
        }

        return null;
    }

    /**
     * The outcome of a session for the history: a code, a plain-language label, whether it was a fault, and —
     * for a fault — what is known about it.
     *
     * `$viewerUserId` is who is reading, so "Ended by you" and "Ended by the other person" can be told apart;
     * without one it is "Ended by a participant".
     *
     * @param  array<string, mixed> $row a `remote_sessions` row (status, end_reason, end_cause, end_detail,
     *                                   ended_by_user_id, ended_at)
     * @return array{code: string, label: string, fault: bool, detail: ?string, at: ?string}
     */
    public static function outcome(array $row, ?int $viewerUserId = null): array
    {
        $status = (string) ($row['status'] ?? '');

        if ($status !== '' && SessionStatus::isLive($status)) {
            return ['code' => self::OUTCOME_IN_PROGRESS, 'label' => 'In progress', 'fault' => false, 'detail' => null, 'at' => null];
        }

        $at    = Clock::iso($row['ended_at'] ?? null);
        $cause = isset($row['end_cause']) && $row['end_cause'] !== ''
            ? (string) $row['end_cause']
            : self::ofReason(isset($row['end_reason']) ? (string) $row['end_reason'] : null);

        // FAILED is a status no code path writes today; a row in it is an error whatever else it says.
        if ($status === SessionStatus::FAILED) {
            $cause = self::ERROR;
        }

        if ($cause === self::ENDED_BY_USER) {
            $endedBy = isset($row['ended_by_user_id']) ? (int) $row['ended_by_user_id'] : null;

            if ($viewerUserId === null || $endedBy === null) {
                return ['code' => self::ENDED_BY_USER, 'label' => 'Ended by a participant', 'fault' => false, 'detail' => null, 'at' => $at];
            }

            return $endedBy === $viewerUserId
                ? ['code' => self::OUTCOME_ENDED_BY_YOU, 'label' => 'Ended by you', 'fault' => false, 'detail' => null, 'at' => $at]
                : ['code' => self::OUTCOME_ENDED_BY_OTHER, 'label' => 'Ended by the other person', 'fault' => false, 'detail' => null, 'at' => $at];
        }

        if ($cause === null || ! isset(self::LABELS[$cause])) {
            return ['code' => self::OUTCOME_NOT_RECORDED, 'label' => 'Ended (cause not recorded)', 'fault' => false, 'detail' => null, 'at' => $at];
        }

        $fault  = in_array($cause, self::FAULTS, true);
        $detail = null;

        if ($fault) {
            $detail = self::cleanDetail(isset($row['end_detail']) ? (string) $row['end_detail'] : null)
                ?? ($cause === self::CONNECTION_LOST
                    ? 'The connection was lost. No further detail was recorded.'
                    : 'Something failed. No further detail was recorded.');
        }

        return ['code' => $cause, 'label' => self::LABELS[$cause], 'fault' => $fault, 'detail' => $detail, 'at' => $at];
    }

    /** A detail as it is stored and shown: one line, at most 500 characters, or null. */
    public static function cleanDetail(?string $detail): ?string
    {
        if ($detail === null) {
            return null;
        }

        $detail = trim((string) preg_replace('/\s+/u', ' ', $detail));

        return $detail === '' ? null : mb_substr($detail, 0, 500);
    }

    /**
     * A name for a sentence, never an address: a guest who joined under an email is "A guest".
     *
     * @param array<string, mixed> $participant
     */
    private static function nameOf(array $participant): string
    {
        $name = trim((string) ($participant['display_name'] ?? ''));

        if ($name === '' || filter_var($name, FILTER_VALIDATE_EMAIL) !== false) {
            return $participant['user_id'] === null ? 'A guest' : 'A participant';
        }

        return $name;
    }

    private static function moment(mixed $value): string
    {
        $timestamp = $value === null ? false : strtotime((string) $value);

        return $timestamp === false ? 'an unknown time' : gmdate('j M Y, H:i', $timestamp) . ' UTC';
    }
}
