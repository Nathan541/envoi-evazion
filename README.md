# Envoi vers Évazion

Module Obsidian qui envoie chaque note d'un petit coffre de saisie sur iPhone dans le dossier « 00 Boîte de réception » du coffre Évazion sur Google Drive, en réutilisant la connexion Google Drive du module Drive View.

## Installation

1. Installez le module BRAT dans Obsidian.
2. Dans BRAT, choisissez « Add Beta plugin » et saisissez `Nathan541/envoi-evazion`.
3. Activez « Envoi vers Évazion » dans les modules tiers.

## Valeurs proposées dans les propriétés

Dans Format, Sujet, Méthode, Aréa, Casquette et Personnes, Obsidian propose les pages du dossier correspondant de `Domaines` dans Évazion (par exemple `Domaines/Sujet`), en plus des valeurs déjà écrites dans le coffre de saisie. La liste est relue au plus une fois par heure, en lecture seule, et reste disponible sans réseau. La commande « Relire les valeurs d'Évazion » la relit tout de suite.

Un dossier ajouté à `Domaines` devient une propriété de plus. Par exemple, `Domaines/Humeur` ajoute « humeur » à chaque nouvelle note, avec ses pages comme valeurs proposées.

À l'envoi, une valeur connue devient un lien vers sa page. La note du téléphone garde le nom simple.

## Notes gardées dans le coffre de saisie

Seules les 5 dernières notes créées restent dans le coffre de saisie. Les autres sont retirées après l'envoi, une fois que Google Drive confirme avoir la note, dans la corbeille du coffre (dossier `.trash`). Rien ne change dans Évazion. Une note pas encore envoyée, modifiée depuis son envoi ou affichée à l'écran reste en place. Le nombre se change dans les réglages du module (« Notes gardées dans ce coffre », 0 pour tout garder).
