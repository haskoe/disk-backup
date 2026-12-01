# disk-backup

Spejler en mappe på en *master* til en eller flere *slave*-diske. Backuppen starter automatisk, når en slave sættes i, og masteren er tilsluttet, og der vises en notifikation ved start og slut.

- Registreringen ligger på diskene selv. Masteren har id og navn i rodmappen, og slaven gemmer kun master-id'et.
- Intet går tabt på slaven. Filer, der er slettet eller ændret på masteren, flyttes til `.disk-backup/slettet/<tidspunkt>/` i stedet for at blive slettet.
- Virker med ext4/btrfs/xfs (med rettigheder og symlinks) og med exFAT/NTFS/FAT (kun filer og tidsstempler).

## Krav

- Linux med systemd og udisks2 (`udisksctl`)
- Node.js ≥ 20 (ingen npm-afhængigheder)
- rsync
- libnotify (`notify-send`) til notifikationer

## Brug

```sh
node disk-backup.js master ~/video                                   # 1) registrér master
node disk-backup.js slave /run/media/$USER/Backup1 --master ~/video  # 2) registrér slave (diskens mountpunkt)
node disk-backup.js install                                          # 3) automatik (én gang pr. maskine)
node disk-backup.js sync /run/media/$USER/Backup1                    # manuel backup (-n = dry-run)
node disk-backup.js status
node disk-backup.js -h
```

### 1. Master

`master MAPPE` skriver `MAPPE/.disk-backup/master.json` med:

- et id
- et navn (standard: mappens navn, eller `--name`)
- evt. `--exclude`-mønstre til rsync, fx `--exclude '.dubletter/'`

Kør kommandoen igen på hver maskine, hvor masteren bruges. Id'et bevares, og maskinen husker, hvilket filsystem (UUID) masteren ligger på, i `~/.config/disk-backup/masters.json`. Så findes masteren, selvom mountpunktet skifter. Masters på diske under `/run/media/$USER` og `/mnt` findes også uden registrering, hvis rodmappen højst ligger tre niveauer nede.

### 2. Slave

`slave DISK --master MAPPE|ID` skriver kun master-id'et i `DISK/.disk-backup/slave.json`. `DISK` skal være diskens mountpunkt. Data lægges i `DISK/<master-navn>/`.

### 3. Automatik

`install` gør to ting:

- Den skriver en systemd-brugerservice, `~/.config/systemd/user/disk-backup@.service`.
- Den skriver en udev-regel og viser den `sudo`-kommando, der installerer reglen.

Når en USB-disk derefter sættes i, sker følgende:

1. Disken mountes via udisks, hvis skrivebordet ikke allerede har gjort det.
2. Er den en slave, og er masteren tilsluttet, kører backuppen med notifikationer.
3. Er masteren ikke tilsluttet, vises en notifikation om det.
4. Er disken ikke en slave, og var det scriptet, der mountede den, afmonteres den igen.

Log: `journalctl --user -u 'disk-backup@*'`

Servicen bruger en fast sti til Node. Er Node installeret med en versionsmanager (mise, asdf, volta), bruges dens shim, ellers `/usr/bin/node`. Så holder backuppen ikke op med at virke, når Node opgraderes. Kan servicen alligevel ikke køre, fx fordi repoet er flyttet, vises en kritisk notifikation. Kør `install` igen efter en flytning.

## Filer på diskene

| Fil | Indhold |
|---|---|
| `<master>/.disk-backup/master.json` | id, navn, udeladelser |
| `<slave>/.disk-backup/slave.json` | master-id |
| `<slave>/.disk-backup/log.tsv` | én linje pr. kørsel: tid, master, resultat, filer, størrelse, fjernede, sekunder |
| `<slave>/.disk-backup/last.json` | seneste vellykkede backup (vises af `status`) |
| `<slave>/.disk-backup/slettet/<tidspunkt>/` | filer, der er slettet eller overskrevet på slaven ved den kørsel. Slet gamle mapper, når pladsen skal bruges |

`.disk-backup/` i masteren kopieres aldrig. Det gør `$RECYCLE.BIN`, `System Volume Information` og `.Trash-*` heller ikke.

## Licens

MIT – se [LICENSE](LICENSE).
