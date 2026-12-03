FROM node:22-bookworm

LABEL maintainer="froala_git_travis_bot@idera.com"

ARG PackageName
ARG PackageVersion
ARG NexusUser
ARG NexusPassword

RUN apt update -y \
    && apt install -y jq unzip curl
WORKDIR /app/
COPY . .

RUN wget --no-check-certificate --user ${NexusUser}  --password ${NexusPassword} https://nexus.tools.froala-infra.com/repository/Froala-npm/${PackageName}/-/${PackageName}-${PackageVersion}.tgz

RUN npm install
RUN npm install -g bower
RUN bower install --allow-root
WORKDIR /app/examples
CMD ["npm","run","start"]