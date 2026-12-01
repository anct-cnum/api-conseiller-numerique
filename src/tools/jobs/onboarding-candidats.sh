#!/bin/bash -l

# Onboarding des candidats : création des comptes puis envoi des e-mails.

cd ${APP_HOME}

src/tools/jobs/create-account-candidats.sh
src/tools/jobs/send-email-candidats.sh
