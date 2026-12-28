FROM alpine:3.20
RUN adduser -D app
USER app
HEALTHCHECK CMD ["true"]
CMD ["sh", "-c", "echo ok"]
