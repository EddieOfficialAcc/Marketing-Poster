"""Email notices for the poster workflow (who must act next, and overdue reminders).

Sent only when SMTP_HOST is set; otherwise notices are skipped and the task list remains the
place to see what needs doing. Addresses come from the intranet profile captured at login
(known_users.email), so people who have never signed in cannot be emailed.
"""
import json
import logging
import os
import queue
import smtplib
import threading
from email.message import EmailMessage

try:
    from .auth import database as auth_database
except ImportError:
    from auth import database as auth_database

logger = logging.getLogger(__name__)
_outbox = queue.Queue(maxsize=500)
_worker = None
_worker_lock = threading.Lock()


def smtp_user():
    return os.environ.get('SMTP_USER') or os.environ.get('SMTP_USERNAME', '')


def configured():
    return bool(os.environ.get('SMTP_HOST'))


def addresses(usernames=(), roles=()):
    """Emails of the given people (account or display name, e.g. POSTER_PURCHASE_SUPERVISORS=Patrick Chan)
    plus everyone holding one of the roles."""
    wanted, found = {str(u).casefold() for u in usernames if u}, set()
    with auth_database() as db:
        for row in db.execute("SELECT username, name, roles, email FROM known_users WHERE email<>''"):
            if ({str(row['username']).casefold(), str(row['name'] or '').casefold()} & wanted
                    or set(json.loads(row['roles'] or '[]')) & set(roles)):
                found.add(row['email'])
    return sorted(found)


def link(campaign_id):
    base = os.environ.get('POSTER_BASE_URL', '').rstrip('/')
    return f'{base}/#task={campaign_id}' if base else ''


def send(to, subject, body):
    """Queue one email; never blocks or fails the request that triggered it."""
    if not configured() or not to:
        return False
    try:
        _outbox.put_nowait((list(to), subject, body))
    except queue.Full:
        logger.warning('email outbox full; dropped: %s', subject)
        return False
    _start_worker()
    return True


def _start_worker():
    global _worker
    with _worker_lock:
        if _worker and _worker.is_alive():
            return
        _worker = threading.Thread(target=_deliver, name='poster-mail', daemon=True)
        _worker.start()


def _smtp_send(to, subject, body):
    message = EmailMessage()
    message['From'] = os.environ.get('SMTP_FROM') or smtp_user() or 'poster@localhost'
    message['To'] = ', '.join(to)
    # Names typed in Excel may contain line breaks (Alt+Enter); headers must be one line.
    message['Subject'] = ' '.join(str(subject).split())
    message.set_content(body)
    port = int(os.environ.get('SMTP_PORT', '587'))
    with smtplib.SMTP(os.environ['SMTP_HOST'], port, timeout=20) as smtp:
        if os.environ.get('SMTP_TLS', 'true').lower() == 'true':
            smtp.starttls()
        if smtp_user():
            smtp.login(smtp_user(), os.environ.get('SMTP_PASSWORD', ''))
        smtp.send_message(message)


def deliver_now(to, subject, body):
    """Send one email and wait for the result (background reminders): True only when the server accepted it,
    so a failed reminder is not recorded as sent and is retried on the next check."""
    if not configured() or not to:
        return False
    try:
        _smtp_send(list(to), subject, body)
        return True
    except Exception:
        logger.exception('email to %s failed: %s', to, subject)
        return False


def _deliver():
    while True:
        to, subject, body = _outbox.get()
        try:
            _smtp_send(to, subject, body)
        except Exception:  # a mail outage must not stop the workflow
            logger.exception('email to %s failed: %s', to, subject)
