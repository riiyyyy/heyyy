import argparse
import getpass
import secrets
from dotenv import load_dotenv

from repository.chat_repository import ChatRepository
from services.auth_service import AuthService, USERNAME_PATTERN, hash_password


def main():
    load_dotenv(override=True)
    parser = argparse.ArgumentParser(
        description="Manage allowed users and secrets for Me n U Memory Chamber."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    add_p = sub.add_parser("add", help="Add or update an allowed user in the local database")
    add_p.add_argument("username", help="Username (2-32 chars: letters, numbers, _, ., -)")
    add_p.add_argument("--password", help="Password (omit to enter interactively)")

    rm_p = sub.add_parser("remove", help="Remove a user from the database and revoke sessions")
    rm_p.add_argument("username", help="Username to remove")

    sub.add_parser("list", help="List configured allowed users (.env and database)")

    hash_p = sub.add_parser("hash-env", help="Generate a hashed credential entry for AUTH_USERS in .env")
    hash_p.add_argument("username", help="Username")

    sub.add_parser("gen-secret", help="Generate a secure random SESSION_SECRET for .env")

    args = parser.parse_args()
    repo = ChatRepository()
    auth = AuthService(repo)

    if args.command == "add":
        pwd = args.password
        if not pwd:
            pwd = getpass.getpass("Password (min 8 chars): ")
            confirm = getpass.getpass("Confirm password: ")
            if pwd != confirm:
                raise SystemExit("Error: Passwords do not match.")
        username = auth.add_db_user(args.username, pwd)
        print(f"User '{username}' saved to database (active allowlist).")

    elif args.command == "remove":
        if auth.remove_db_user(args.username):
            print(f"User '{args.username.strip().lower()}' removed and sessions revoked.")
        else:
            print(f"User '{args.username.strip().lower()}' was not found in the database.")

    elif args.command == "list":
        users = auth.list_users()
        if not users:
            print("No allowed users configured yet. Access is currently locked (fail-closed).")
        else:
            for u in users:
                print(f"- {u['username']} (source: {u['source']})")

    elif args.command == "hash-env":
        norm = args.username.strip().lower()
        if not USERNAME_PATTERN.match(norm):
            raise SystemExit("Error: Username must be 2-32 chars (letters, numbers, _, ., -).")
        pwd = getpass.getpass("Password (min 8 chars): ")
        confirm = getpass.getpass("Confirm password: ")
        if pwd != confirm:
            raise SystemExit("Error: Passwords do not match.")
        print(f"{norm}:{hash_password(pwd)}")

    elif args.command == "gen-secret":
        print(secrets.token_hex(32))


if __name__ == "__main__":
    main()
