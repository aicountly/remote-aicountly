<?php

declare(strict_types=1);

namespace App\Domain\Contacts;

/**
 * AICOUNTLY Contacts did not give an answer Remote can use: it was down, it
 * timed out, it refused the session (401) or the request (anything else that is
 * not a plain "no such contact").
 *
 * It is never the caller's own sign-out. The portal vouched for the session a
 * moment ago (ApiAuthFilter); a Contacts that does not know it has said nothing
 * about the person, only that Contacts cannot be asked just now.
 */
final class ContactsUnavailable extends \RuntimeException
{
    public function __construct(public readonly string $reason, public readonly int $httpStatus = 0)
    {
        parent::__construct('Contacts could not answer (' . $reason . ').');
    }
}
