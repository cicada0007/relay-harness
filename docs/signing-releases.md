# Signing a release with your key

Every Relay release can be signed by both founders' hardware security keys (D-78). The installer and `relay update` check the signatures before they install anything. This page is everything you need to do with your key.

## What gets signed

Each release folder (`relayevals.com/harness/releases/v<version>/`) has a `SHA256SUMS` that lists every tarball and the release's manifest (`latest.json`, or `beta.json` for a beta). Signing that one file signs the whole release. The signatures go next to it, in `SHA256SUMS.sig`, one after the other, one per key.

They are standard OpenSSH signatures (`ssh-keygen -Y sign`, namespace `release@relayevals.com`). A release passes when **2 different people** signed it: by default, both founders. A person's spare key counts as that person, never as a second one.

Nothing needs to be installed to check a signature: the installer and Relay check it in Node, which every Relay machine has.

## Once: make your key and pin it

You need a FIDO2 security key (a YubiKey 5, for example) and OpenSSH 8.2 or newer **with security-key support**. On macOS the system's `ssh-keygen` has none ("No FIDO SecurityKeyProvider specified"), so install Homebrew's:

```bash
brew install openssh
/opt/homebrew/bin/ssh-keygen -t ed25519-sk -O resident -C you@relayevals.com -f ~/.ssh/relay_release_sk
```

Touch the key when it blinks. If your key is too old for `ed25519-sk`, use `-t ecdsa-sk`. `-O resident` keeps the key on the device, so on a new laptop `ssh-keygen -K` gets it back. Set a FIDO2 PIN on the key too, so a lost key is less useful to whoever finds it.

Then make a **spare** the same way on a second key, with the same email, and put it somewhere safe that only you can reach. It is how you sign if your main key breaks or goes missing.

Pin both public keys. Open `scripts/release-trust.json` and add one entry per key, the email and the first two words of the `.pub` file:

```json
"signers": [
	{ "principal": "you@relayevals.com", "key": "sk-ssh-ed25519@openssh.com AAAAGnNr...", "note": "main key" },
	{ "principal": "you@relayevals.com", "key": "sk-ssh-ed25519@openssh.com AAAAGnNr...", "note": "spare, in the safe" },
	{ "principal": "cofounder@relayevals.com", "key": "sk-ssh-ed25519@openssh.com AAAAGnNr...", "note": "main key" },
	{ "principal": "cofounder@relayevals.com", "key": "sk-ssh-ed25519@openssh.com AAAAGnNr...", "note": "spare" }
]
```

Run `node scripts/sync-release-trust.mjs`. It copies the keys into `install.sh` and into Relay itself, and refuses anything that is not a hardware key. Commit the change and merge it like any other.

**From the release that carries the keys on, every release must be signed**: the publish script refuses to publish one that is not, the installer refuses to install one that is not, and `relay update` warns about it.

## Each release: sign it

Both founders at one Mac, each with their key plugged in:

```bash
node scripts/publish-release-local.mjs --publish \
  --sign-key ~/.ssh/relay_release_sk --sign-key ~/.ssh/cofounder_release_sk
```

Each key is asked for two touches: the release and its beta. A dry run (without `--publish`) can sign too, if you want to rehearse; the real run builds again and asks again.

If your co-founder is somewhere else, run it with your key alone. Before it uploads anything it stops and prints two files to send them. They sign each one with their key:

```bash
node scripts/sign-release.mjs sign SHA256SUMS --key ~/.ssh/relay_release_sk
# or, without a checkout of the repository:
ssh-keygen -Y sign -n release@relayevals.com -f ~/.ssh/relay_release_sk SHA256SUMS
```

and send back the `SHA256SUMS.sig` it writes. You add each one with the command the script printed (`node scripts/sign-release.mjs add ...`, which refuses a signature that does not count) and press Enter. Nothing is uploaded until both releases have enough signatures.

Signing says you vouch for the files. Before you sign a file someone sent you, check that its version is the one you are releasing, and its lines are the ones the dry run printed.

## Check a release by hand

```bash
curl -fsSLO https://relayevals.com/harness/releases/v0.6.130/SHA256SUMS
curl -fsSLO https://relayevals.com/harness/releases/v0.6.130/SHA256SUMS.sig
node scripts/sign-release.mjs verify SHA256SUMS
```

Or with OpenSSH alone: split `SHA256SUMS.sig` into its signatures (each runs from `-----BEGIN SSH SIGNATURE-----` to `-----END SSH SIGNATURE-----`), write the pinned keys as an `allowed_signers` file (`you@relayevals.com namespaces="release@relayevals.com" sk-ssh-ed25519@openssh.com AAAA...`), and for each signature:

```bash
ssh-keygen -Y verify -f allowed_signers -I you@relayevals.com -n release@relayevals.com -s one.sig < SHA256SUMS
```

Relay is stricter than `ssh-keygen` in one way: a hardware-key signature must say the key was touched.

## Turn the switch on

The installer never installs a release whose signature is missing or does not verify once keys are pinned (product call, 25 Nov 2026): it stops, installs nothing, and asks the person to run it again in a few minutes. Until you change it, `relay update` is **warn-only**: a release that is not signed, or whose signatures do not verify, is installed with one warning, because it still passed its SHA-256 checksum. Before release keys are pinned there is no check at all, and nothing new is printed.

Try the strict mode on your own machine first; this changes nothing for anyone else:

```bash
RELAY_REQUIRE_SIGNATURE=1 relay update
curl -fsSL https://relayevals.com/install.sh | RELAY_REQUIRE_SIGNATURE=1 sh
```

To make it the default for everyone, set `"requireSignatureByDefault": true` in `scripts/release-trust.json`, run `node scripts/sync-release-trust.mjs`, and release. From then on `relay update` refuses a release without enough valid signatures too. `RELAY_REQUIRE_SIGNATURE=0` lets `relay update` install an old unsigned version on purpose; the installer accepts it but still refuses.

## Withdraw a bad version

The same keys sign the switch-off list (D-80): `relayevals.com/harness/withdrawn.json`, the versions you have withdrawn, each with the reason in plain words and the version to update to. A Relay with the check switched on reads it within the hour and tells the person, in one sentence, to update. No release is needed:

```bash
node scripts/publish-release-local.mjs --withdraw 0.6.130 --reason "It can delete files outside the project folder." \
  --update-to 0.6.131 --sign-key ~/.ssh/relay_release_sk                 # dry run: shows the list, signs it
node scripts/publish-release-local.mjs --publish --withdraw 0.6.130 --reason "..." --update-to 0.6.131 \
  --sign-key ~/.ssh/relay_release_sk --sign-key ~/.ssh/cofounder_release_sk
node scripts/publish-release-local.mjs --publish --restore 0.6.130 --sign-key ...   # take it off the list
```

The list is signed for its own purpose (`withdrawn@relayevals.com`), so a release signature can never pass for it. Both of you sign it, as for a release; a co-founder elsewhere signs `withdrawn.json` with `node scripts/sign-release.mjs sign withdrawn.json --key ...`. Withdrawing does not move `stable`: release the fix (or point `stable` back) as well.

The check is off until you switch it on: `"checkWithdrawnByDefault": true` in `scripts/release-trust.json`, sync, release. `RELAY_WITHDRAWN_CHECK=1` tries it on one machine first.

## When a key is lost, broken or stolen

- **You still have your spare.** Sign with it: it counts as you. Then, in `scripts/release-trust.json`, delete the lost key, add a new spare, sync, and release. That release is checked against the keys people already have, which still include your spare, and it brings the new list with it.
- **A key may have been stolen.** Do the same, the same day. One key alone can never sign a release, because both of you must sign.
- **Both of your keys are gone.** No release can reach 2 people any more, so installed copies of Relay cannot check a new one: warn-only, `relay update` installs it with a warning; once the switch is on, it refuses it (the installer always does). Pin new keys, release signed with them, and ask people to reinstall with the installer (`curl -fsSL https://relayevals.com/install.sh | sh`), which carries the new keys. Keeping the spare safe is what avoids this.
- **A founder leaves.** Remove their keys and set `required` to the number of people who will sign, in the same change. Their last signature is needed for that release, or the spare's.

The installer is downloaded over HTTPS from relayevals.com and is not itself signed: the keys it carries are as trustworthy as that download. Installed copies of Relay check every update against the keys they already have.
