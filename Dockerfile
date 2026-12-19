FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /grocery-duo .

FROM gcr.io/distroless/static
COPY --from=build /grocery-duo /grocery-duo
CMD ["/grocery-duo"]
