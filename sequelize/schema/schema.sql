--
-- PostgreSQL database dump
--



SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;


--
-- Name: age_eligibility; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.age_eligibility AS (
	age_max integer,
	age_min integer,
	all_ages boolean,
	population_served character varying
);


--
-- Name: enum_metadata_last_action_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.enum_metadata_last_action_type AS ENUM (
    'create',
    'update',
    'delete'
);


--
-- Name: enum_nyc_districts_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.enum_nyc_districts_type AS ENUM (
    'community',
    'congressional',
    'school',
    'state_assembly_district',
    'state_assembly_district_water_areas',
    'us_congressional_district',
    'us_congressional_district_water_areas',
    'state_senate_district',
    'state_senate_district_water_areas',
    'municipal_court_district',
    'municipal_court_district_water_areas',
    'city_council_district',
    'city_council_district_water_areas',
    'election_district',
    'election_district_water_areas'
);


--
-- Name: do_delete_slug_on_location_delete(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_delete_slug_on_location_delete() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              delete from location_slug_redirects where location_id = OLD.id;
              return OLD;
            end;
            $$;


--
-- Name: do_init_slug_on_location_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_init_slug_on_location_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              NEW.slug := get_slug(NEW.id);
              PERFORM update_slug_on_location(NEW.slug, NEW.id);
              return NEW;
            end;
            $$;


--
-- Name: do_init_slug_on_organization_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_init_slug_on_organization_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE 
              location_to_update record;
              new_slug varchar;
              old_slug varchar;
            begin

              -- only update if organization.name has changed
              IF NEW.name <> OLD.name THEN
                -- look up all of the locations, and for each one, update the slug
                FOR location_to_update IN
                        SELECT id, slug FROM locations l 
                        where l.organization_id = NEW.id
                        order by l.created_at ASC
                    LOOP

                        new_slug := get_slug(location_to_update.id);
                        old_slug := location_to_update.slug;

                        IF (old_slug is null) or (new_slug <> old_slug)  THEN
                          PERFORM update_slug_on_location(new_slug, location_to_update.id);
                        END IF;
                    END LOOP;
                END IF;
              RETURN NEW;
            end;
            $$;


--
-- Name: do_init_slug_on_physical_addresses_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_init_slug_on_physical_addresses_insert() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE 
              old_slug varchar;
              new_slug varchar;
            begin
              select slug into old_slug from locations where locations.id = NEW.location_id;

              new_slug := get_slug(NEW.location_id);

              IF (old_slug is null) or (new_slug <> old_slug) THEN

                -- update locations.slug column
                PERFORM update_slug_on_location(new_slug, NEW.location_id);

              END IF;

              RETURN NEW;
            end;
            $$;


--
-- Name: do_init_slug_on_physical_addresses_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_init_slug_on_physical_addresses_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            DECLARE 
              old_slug varchar;
              new_slug varchar;
            begin
              -- only do update if the address field changes
              IF NEW.address_1 <> OLD.address_1 THEN

                select slug into old_slug from locations where locations.id = NEW.location_id;

                -- update locations.slug column
                new_slug := get_slug(NEW.location_id);

                IF (old_slug is null) or (new_slug <> old_slug) THEN

                  PERFORM update_slug_on_location(new_slug, NEW.location_id);

                END IF;

              END IF;
              RETURN NEW;
            end;
            $$;


--
-- Name: do_insert_into_location_slug_redirects_on_locations_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.do_insert_into_location_slug_redirects_on_locations_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin

              IF OLD.slug is not null and NEW.slug is not null and OLD.slug <> NEW.slug
                AND NOT EXISTS(select * from location_slug_redirects where slug = OLD.slug) THEN

                insert into location_slug_redirects(slug, location_id, created_at, updated_at) 
                  values (OLD.slug, NEW.id, NOW(), NOW());
              END IF;
              RETURN NEW;
            end;
            $$;


--
-- Name: get_last_validated_date_for_location(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_last_validated_date_for_location(_location_id uuid) RETURNS timestamp with time zone
    LANGUAGE sql
    AS $$
    select max(metadata.created_at) as "lastValidatedDateForLocation"
    from locations
    left join service_at_locations sal on sal.location_id = locations.id
    left join services on sal.service_id = services.id
    left join service_languages on service_languages.service_id = services.id
    left join holiday_schedules on holiday_schedules.service_id = services.id
    left join service_areas on service_areas.service_id = services.id
    left join eligibility on eligibility.service_id = services.id
    left join service_taxonomy_specific_attributes 
      on service_taxonomy_specific_attributes.service_id = services.id
    left join required_documents on required_documents.service_id = services.id
    left join documents_infos on documents_infos.service_id = services.id
    left join phones on (phones.service_id = services.id or phones.location_id = locations.id)
    left join event_related_info on 
      (event_related_info.service_id = services.id or 
        event_related_info.location_id = locations.id)
    left join accessibility_for_disabilities on 
      accessibility_for_disabilities.location_id = locations.id
    join metadata on (
      (metadata.resource_table = 'locations' 
        and metadata.resource_id = locations.id) or
      (metadata.resource_table = 'accessibility_for_disabilities' and 
        metadata.resource_id = accessibility_for_disabilities.id) or
      (metadata.resource_table = 'service_languages' and 
        metadata.resource_id = service_languages.id) or
      (metadata.resource_table = 'holiday_schedules' and 
        metadata.resource_id = holiday_schedules.id) or
      (metadata.resource_table = 'service_areas' and 
        metadata.resource_id = service_areas.id) or
      (metadata.resource_table = 'eligibility' and 
        metadata.resource_id = eligibility.id) or
      (metadata.resource_table = 'service_taxonomy_specific_attributes' and 
        metadata.resource_id = service_taxonomy_specific_attributes.id) or
      (metadata.resource_table = 'required_documents' and 
        metadata.resource_id = required_documents.id) or
      (metadata.resource_table = 'documents_infos' and 
        metadata.resource_id = documents_infos.id) or
      (metadata.resource_table = 'phones' and 
        metadata.resource_id = phones.id) or
      (metadata.resource_table = 'event_related_info' and 
        metadata.resource_id = event_related_info.id) or
      (metadata.resource_table = 'services' and 
        metadata.resource_id = services.id)
    )
    where locations.id = _location_id
          $$;


--
-- Name: get_slug(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_slug(loc_id uuid) RETURNS character varying
    LANGUAGE plpgsql
    AS $$
            declare 
               -- variable declaration
              _slug varchar;
              slug_with_suffix_count varchar;
              slug_without_suffix_count varchar;
              org_name varchar;
              _neighborhood varchar;
              _slug_exists boolean;
              address_1 varchar;
              suffix_count int = 2;
            begin
              -- first check if he has a physical_address associated with him.
              -- if he does not, then return null
              if not exists (select * from physical_addresses where location_id = loc_id) then
                RAISE LOG
                  'location % does not yet have a physical address initialized. skipping...',
                  loc_id;
                return null;
              end if;

              -- get the organization name
              select o.name into org_name from organizations o
              inner join locations l on l.organization_id = o.id
              where l.id = loc_id;

              -- get the area
              select neighborhood into _neighborhood 
              from locations_geocoded_metadata where location_id = loc_id;

              if org_name is not null then
                _slug := org_name; 
              END IF;

              if _neighborhood is not null then
                _slug := _slug || ' ' || _neighborhood; 
              END IF;

              _slug := translate_slug_characters(_slug);

              _slug_exists := slug_exists(_slug, loc_id);

              -- check if the slug exists in the location_slugs table
              if _slug_exists then
                -- if it does exist, then get the address and append it
                select pa.address_1 into address_1 
                from physical_addresses pa 
                where pa.location_id = loc_id;

                if address_1 is not null then
                  _slug := translate_slug_characters(_slug || ' ' || address_1);
                end if;

              end if;

              slug_without_suffix_count := _slug;

              _slug_exists := slug_exists(_slug, loc_id);

              if _slug_exists then

                -- check if the slug exists in the location_slugs table
                while _slug_exists loop

                  slug_with_suffix_count := 
                  translate_slug_characters(slug_without_suffix_count || ' ' || suffix_count);

                  
                  suffix_count := suffix_count + 1;

                  _slug_exists := slug_exists(slug_with_suffix_count, loc_id);

                end loop;

                _slug := slug_with_suffix_count;

              end if;

              return _slug; 
            end;
            $$;


--
-- Name: handle_accessibility_for_disabilities_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_accessibility_for_disabilities_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        begin
          PERFORM update_last_validated_at_on_locations(ARRAY[NEW.location_id]);

          return NEW;
        end;
        $$;


--
-- Name: handle_event_related_info_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_event_related_info_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin

              PERFORM update_last_validated_at_on_locations(
                (
                  select array_agg(sal.location_id) 
                      from service_at_locations sal 
                      where sal.service_id = NEW.service_id
                ) || 
                ARRAY[NEW.location_id]
              );

              return NEW;
            end;
            $$;


--
-- Name: handle_everything_with_service_id_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_everything_with_service_id_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              PERFORM update_last_validated_at_on_locations(
                  (
                    select array_agg(sal.location_id) 
                    from service_at_locations sal
                    where sal.service_id = NEW.service_id
                  )
                );
              return NEW;
            end;
            $$;


--
-- Name: handle_locations_insert_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_locations_insert_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              NEW.last_validated_at := NOW();
              return NEW;
            end;
            $$;


--
-- Name: handle_locations_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_locations_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        begin
          if 
            (NEW.name <> OLD.name) OR
            (NEW.description <> OLD.description) OR
            (NEW.transportation <> OLD.transportation) OR
            (NOT (NEW.position ~= OLD.position)) OR
            (NEW.organization_id <> OLD.organization_id) OR
            (NEW.additional_info <> OLD.additional_info) 
            then
              PERFORM update_last_validated_at_on_locations(ARRAY[NEW.id]);
          end if;

          return NEW;
        end;
        $$;


--
-- Name: handle_phones_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_phones_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              PERFORM update_last_validated_at_on_locations(
                (
                  select array_agg(sal.location_id) 
                      from service_at_locations sal 
                      where sal.service_id = NEW.service_id
                ) ||
                ARRAY[NEW.location_id]
              );

              return NEW;
            end;
            $$;


--
-- Name: handle_service_at_locations_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_service_at_locations_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              PERFORM update_last_validated_at_on_locations(
                  (
                    select array_agg(sal.location_id) 
                    from service_at_locations sal
                    where sal.id = NEW.id
                  )
                );
              return NEW;
            end;
            $$;


--
-- Name: handle_services_insert_update_trigger(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_services_insert_update_trigger() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
            begin
              PERFORM update_last_validated_at_on_locations(
                  (
                    select array_agg(sal.location_id) 
                      from service_at_locations sal
                      where sal.service_id = NEW.id
                  )
                );
              return NEW;
            end;
            $$;


--
-- Name: slug_exists(character varying, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.slug_exists(_slug character varying, loc_id uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
            declare 
              location_slug_count int;
              loc record;
          begin
              return exists(
                select * 
                from locations where locations.slug = _slug 
                and locations.id <> loc_id
              );
          end;
          $$;


--
-- Name: translate_slug_characters(character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.translate_slug_characters(slug character varying) RETURNS character varying
    LANGUAGE plpgsql
    AS $$
          begin
            return lower(
              regexp_replace(
                regexp_replace(
                  trim(
                    both ' ' from slug
                  ),
                  '[^A-Za-z0-9 -]',
                  '',
                  'g'
                ),
                '[ -]+',
                '-',
                'g'
              )
            );
          end;
          $$;


--
-- Name: update_last_validated_at_on_location(uuid, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_last_validated_at_on_location(loc_id uuid, _last_validated_at timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS void
    LANGUAGE plpgsql
    AS $$
        begin
          update locations set last_validated_at = (
            CASE
              when _last_validated_at is null then NOW()
              else _last_validated_at
            end
          ) 
          where id = loc_id;
        end;
        $$;


--
-- Name: update_last_validated_at_on_locations(uuid[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_last_validated_at_on_locations(location_ids uuid[]) RETURNS void
    LANGUAGE plpgsql
    AS $$
            declare 
              location_id uuid;
            begin
              IF location_ids IS NOT NULL THEN
                FOREACH location_id IN array location_ids
                LOOP
                  PERFORM update_last_validated_at_on_location(location_id);
                END LOOP;
              end if;
            end;
            $$;


--
-- Name: update_slug_on_location(character varying, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_slug_on_location(_slug character varying, loc_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
          begin
            if _slug is not null then
              update locations set slug = _slug where id = loc_id;
            end if;
          end;
          $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: SequelizeMeta; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SequelizeMeta" (
    name character varying(255) NOT NULL
);


--
-- Name: accessibility_for_disabilities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accessibility_for_disabilities (
    id uuid NOT NULL,
    accessibility text,
    details text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid
);


--
-- Name: account_emailaddress; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account_emailaddress (
    id integer NOT NULL,
    email character varying(254) NOT NULL,
    verified boolean NOT NULL,
    "primary" boolean NOT NULL,
    user_id bigint NOT NULL
);


--
-- Name: account_emailaddress_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.account_emailaddress ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.account_emailaddress_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: account_emailconfirmation; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account_emailconfirmation (
    id integer NOT NULL,
    created timestamp with time zone NOT NULL,
    sent timestamp with time zone,
    key character varying(64) NOT NULL,
    email_address_id integer NOT NULL
);


--
-- Name: account_emailconfirmation_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.account_emailconfirmation ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.account_emailconfirmation_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: accounts_customuser; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts_customuser (
    id bigint NOT NULL,
    password character varying(128) NOT NULL,
    last_login timestamp with time zone,
    is_superuser boolean NOT NULL,
    username character varying(150) NOT NULL,
    first_name character varying(150) NOT NULL,
    last_name character varying(150) NOT NULL,
    email character varying(254) NOT NULL,
    is_staff boolean NOT NULL,
    is_active boolean NOT NULL,
    date_joined timestamp with time zone NOT NULL,
    phone character varying(255) NOT NULL,
    image character varying(100),
    image_url text,
    timezone character varying(50) NOT NULL,
    title character varying(255) NOT NULL
);


--
-- Name: accounts_customuser_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts_customuser_groups (
    id bigint NOT NULL,
    customuser_id bigint NOT NULL,
    group_id integer NOT NULL
);


--
-- Name: accounts_customuser_groups_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.accounts_customuser_groups ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.accounts_customuser_groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: accounts_customuser_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.accounts_customuser ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.accounts_customuser_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: accounts_customuser_user_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.accounts_customuser_user_permissions (
    id bigint NOT NULL,
    customuser_id bigint NOT NULL,
    permission_id integer NOT NULL
);


--
-- Name: accounts_customuser_user_permissions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.accounts_customuser_user_permissions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.accounts_customuser_user_permissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_group; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_group (
    id integer NOT NULL,
    name character varying(150) NOT NULL
);


--
-- Name: auth_group_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_group ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_group_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_group_permissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_group_permissions (
    id bigint NOT NULL,
    group_id integer NOT NULL,
    permission_id integer NOT NULL
);


--
-- Name: auth_group_permissions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_group_permissions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_group_permissions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_permission; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_permission (
    id integer NOT NULL,
    name character varying(255) NOT NULL,
    content_type_id integer NOT NULL,
    codename character varying(100) NOT NULL
);


--
-- Name: auth_permission_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.auth_permission ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.auth_permission_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: comment_likes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comment_likes (
    id integer NOT NULL,
    comment_id uuid NOT NULL,
    ip_address character varying(45)
);


--
-- Name: comment_likes_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.comment_likes_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: comment_likes_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.comment_likes_id_seq OWNED BY public.comment_likes.id;


--
-- Name: comments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.comments (
    id uuid NOT NULL,
    content text,
    posted_by text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    service_at_location_id uuid,
    contact_info text,
    reply_to_id uuid,
    hidden boolean,
    report_count integer DEFAULT 0 NOT NULL,
    exclude boolean DEFAULT false
);


--
-- Name: django_admin_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_admin_log (
    id integer NOT NULL,
    action_time timestamp with time zone NOT NULL,
    object_id text,
    object_repr character varying(200) NOT NULL,
    action_flag smallint NOT NULL,
    change_message text NOT NULL,
    content_type_id integer,
    user_id bigint NOT NULL,
    CONSTRAINT django_admin_log_action_flag_check CHECK ((action_flag >= 0))
);


--
-- Name: django_admin_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_admin_log ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_admin_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_content_type; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_content_type (
    id integer NOT NULL,
    app_label character varying(100) NOT NULL,
    model character varying(100) NOT NULL
);


--
-- Name: django_content_type_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_content_type ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_content_type_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_migrations (
    id bigint NOT NULL,
    app character varying(255) NOT NULL,
    name character varying(255) NOT NULL,
    applied timestamp with time zone NOT NULL
);


--
-- Name: django_migrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.django_migrations ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.django_migrations_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: django_session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.django_session (
    session_key character varying(40) NOT NULL,
    session_data text NOT NULL,
    expire_date timestamp with time zone NOT NULL
);


--
-- Name: documents_infos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.documents_infos (
    id uuid NOT NULL,
    recertification_time text,
    grace_period text,
    additional_info text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    service_id uuid
);


--
-- Name: eligibility; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.eligibility (
    id uuid NOT NULL,
    eligible_values jsonb NOT NULL,
    description text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    parameter_id uuid,
    service_id uuid
);


--
-- Name: eligibility_parameters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.eligibility_parameters (
    id uuid NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);


--
-- Name: error_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.error_reports (
    id uuid NOT NULL,
    general_location_error boolean DEFAULT false NOT NULL,
    services uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL,
    content text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid
);


--
-- Name: event_related_info; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_related_info (
    id uuid NOT NULL,
    event text NOT NULL,
    information text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    service_id uuid
);


--
-- Name: holiday_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.holiday_schedules (
    id uuid,
    closed boolean,
    opens_at time without time zone,
    closes_at time without time zone,
    start_date date,
    end_date date,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    location_id uuid,
    service_id uuid,
    service_at_location_id uuid,
    weekday integer,
    occasion text,
    freq text,
    "interval" integer,
    byday text,
    bymonthday text,
    valid_from date,
    valid_to date,
    description text,
    exdates date[],
    bymonth text,
    CONSTRAINT holiday_schedules_freq_check CHECK ((freq = ANY (ARRAY['WEEKLY'::text, 'MONTHLY'::text, 'YEARLY'::text]))),
    CONSTRAINT holiday_schedules_recurrence_check CHECK (((COALESCE(freq, ''::text) = ANY (ARRAY['MONTHLY'::text, 'YEARLY'::text])) OR (((byday IS NULL) OR (byday !~ '[0-9]'::text)) AND (bymonthday IS NULL)))),
    CONSTRAINT holiday_schedules_yearly_check CHECK (((freq IS DISTINCT FROM 'YEARLY'::text) OR (bymonth IS NOT NULL)))
);


--
-- Name: holiday_schedules_20220827_backup; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.holiday_schedules_20220827_backup (
    id uuid,
    closed boolean,
    opens_at time without time zone,
    closes_at time without time zone,
    start_date date,
    end_date date,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    location_id uuid,
    service_id uuid,
    service_at_location_id uuid,
    weekday integer,
    occasion text
);


--
-- Name: languages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.languages (
    id uuid NOT NULL,
    language text,
    name text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);


--
-- Name: location_comment_highlights; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.location_comment_highlights (
    id uuid NOT NULL,
    location_id uuid NOT NULL,
    last_comment_timestamp timestamp with time zone NOT NULL,
    openai_output_json jsonb,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);


--
-- Name: location_languages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.location_languages (
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    language_id uuid NOT NULL,
    location_id uuid NOT NULL
);


--
-- Name: location_photos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.location_photos (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    location_id uuid NOT NULL,
    s3_bucket text NOT NULL,
    s3_key text NOT NULL,
    content_type text NOT NULL,
    byte_size integer NOT NULL,
    width integer,
    height integer,
    original_filename text,
    sha256 text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_s3_key text,
    source_content_type text,
    source_width integer,
    source_height integer,
    crop jsonb
);


--
-- Name: location_slug_redirects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.location_slug_redirects (
    slug character varying(255) NOT NULL,
    location_id uuid,
    created_at timestamp with time zone,
    updated_at timestamp with time zone
);


--
-- Name: location_suggestions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.location_suggestions (
    id uuid NOT NULL,
    name text,
    "position" public.geometry,
    taxonomy_ids text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL
);


--
-- Name: locations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.locations (
    id uuid NOT NULL,
    name text,
    description text,
    transportation text,
    "position" public.geometry,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    organization_id uuid,
    additional_info text,
    hidden_from_search boolean,
    slug character varying(255),
    last_validated_at timestamp with time zone,
    name_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, name)) STORED,
    streetview_url text
);


--
-- Name: nyc_districts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.nyc_districts (
    district_id integer,
    geometry public.geometry(MultiPolygon),
    type public.enum_nyc_districts_type
);


--
-- Name: nyc_neighborhood_geometries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.nyc_neighborhood_geometries (
    neighborhood character varying(255),
    borough character varying(255),
    geometry public.geometry(Polygon)
);


--
-- Name: locations_geocoded_metadata; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.locations_geocoded_metadata AS
 SELECT l.id AS location_id,
    neighborhoods.neighborhood,
    boroughs.borough,
    school_district.school_district_id,
    congressional_district.congressional_district_id,
    community_district.community_district_id,
    state_assembly_district.state_assembly_district_id,
    state_assembly_district_water_areas.state_assembly_district_water_areas_district_id,
    us_congressional_district.us_congressional_district_id,
    us_congressional_district_water_areas.us_congressional_district_water_areas_district_id,
    state_senate_district.state_senate_district_id,
    state_senate_district_water_areas.state_senate_district_water_areas_district_id,
    municipal_court_district.municipal_court_district_id,
    municipal_court_district_water_areas.municipal_court_district_water_areas_district_id,
    city_council_district.city_council_district_id,
    city_council_district_water_areas.city_council_district_water_areas_district_id,
    election_district.election_district_id,
    election_district_water_areas.election_district_water_areas_district_id
   FROM public.locations l,
    LATERAL ( SELECT nng.neighborhood
           FROM public.nyc_neighborhood_geometries nng
          WHERE public.st_contains(nng.geometry, public.st_setsrid(l."position", 4326))) neighborhoods,
    LATERAL ( SELECT nng.borough
           FROM public.nyc_neighborhood_geometries nng
          WHERE public.st_contains(nng.geometry, public.st_setsrid(l."position", 4326))) boroughs,
    LATERAL ( SELECT nd.district_id AS school_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'school'::public.enum_nyc_districts_type))) school_district,
    LATERAL ( SELECT nd.district_id AS congressional_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'congressional'::public.enum_nyc_districts_type))) congressional_district,
    LATERAL ( SELECT nd.district_id AS community_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'community'::public.enum_nyc_districts_type))) community_district,
    LATERAL ( SELECT nd.district_id AS state_assembly_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'state_assembly_district'::public.enum_nyc_districts_type))) state_assembly_district,
    LATERAL ( SELECT nd.district_id AS state_assembly_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'state_assembly_district_water_areas'::public.enum_nyc_districts_type))) state_assembly_district_water_areas,
    LATERAL ( SELECT nd.district_id AS us_congressional_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'us_congressional_district'::public.enum_nyc_districts_type))) us_congressional_district,
    LATERAL ( SELECT nd.district_id AS us_congressional_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'us_congressional_district_water_areas'::public.enum_nyc_districts_type))) us_congressional_district_water_areas,
    LATERAL ( SELECT nd.district_id AS state_senate_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'state_senate_district'::public.enum_nyc_districts_type))) state_senate_district,
    LATERAL ( SELECT nd.district_id AS state_senate_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'state_senate_district_water_areas'::public.enum_nyc_districts_type))) state_senate_district_water_areas,
    LATERAL ( SELECT nd.district_id AS municipal_court_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'municipal_court_district'::public.enum_nyc_districts_type))) municipal_court_district,
    LATERAL ( SELECT nd.district_id AS municipal_court_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'municipal_court_district_water_areas'::public.enum_nyc_districts_type))) municipal_court_district_water_areas,
    LATERAL ( SELECT nd.district_id AS city_council_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'city_council_district'::public.enum_nyc_districts_type))) city_council_district,
    LATERAL ( SELECT nd.district_id AS city_council_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'city_council_district_water_areas'::public.enum_nyc_districts_type))) city_council_district_water_areas,
    LATERAL ( SELECT nd.district_id AS election_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'election_district'::public.enum_nyc_districts_type))) election_district,
    LATERAL ( SELECT nd.district_id AS election_district_water_areas_district_id
           FROM public.nyc_districts nd
          WHERE (public.st_contains(nd.geometry, public.st_setsrid(l."position", 4326)) AND (nd.type = 'election_district_water_areas'::public.enum_nyc_districts_type))) election_district_water_areas;


--
-- Name: metadata; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.metadata (
    id uuid NOT NULL,
    resource_id uuid NOT NULL,
    resource_table text NOT NULL,
    last_action_date timestamp with time zone NOT NULL,
    last_action_type public.enum_metadata_last_action_type NOT NULL,
    field_name text,
    previous_value text,
    replacement_value text,
    updated_by text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    source text
);


--
-- Name: nyc_neighborhoods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.nyc_neighborhoods (
    zip_code character varying(255) NOT NULL,
    neighborhood character varying(255)
);


--
-- Name: openai_rate_limit_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.openai_rate_limit_state (
    key text NOT NULL,
    window_start bigint DEFAULT 0 NOT NULL,
    window_count integer DEFAULT 0 NOT NULL,
    cb_failures integer DEFAULT 0 NOT NULL,
    cb_opened_at bigint DEFAULT 0 NOT NULL
);


--
-- Name: organizations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organizations (
    id uuid NOT NULL,
    name text NOT NULL,
    description text,
    email text,
    url text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    name_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, name)) STORED,
    partners boolean DEFAULT false NOT NULL
);


--
-- Name: payments_accepted; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payments_accepted (
    id uuid NOT NULL,
    payment text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    service_id uuid
);


--
-- Name: phones; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.phones (
    id uuid NOT NULL,
    number text NOT NULL,
    extension integer,
    type text,
    language text,
    description text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    organization_id uuid,
    service_id uuid,
    service_at_location_id uuid
);


--
-- Name: physical_addresses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.physical_addresses (
    id uuid NOT NULL,
    address_1 text NOT NULL,
    city text NOT NULL,
    region text,
    state_province text NOT NULL,
    postal_code text NOT NULL,
    country text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_suggestion_id uuid,
    location_id uuid
);


--
-- Name: redirects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.redirects (
    old_slug text NOT NULL,
    new_slug text
);


--
-- Name: redirects_old_slug_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.redirects_old_slug_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: redirects_old_slug_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.redirects_old_slug_seq OWNED BY public.redirects.old_slug;


--
-- Name: regular_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.regular_schedules (
    id uuid NOT NULL,
    weekday integer NOT NULL,
    opens_at time without time zone,
    closes_at time without time zone,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    service_id uuid,
    service_at_location_id uuid
);


--
-- Name: required_documents; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.required_documents (
    id uuid NOT NULL,
    document text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    service_id uuid
);


--
-- Name: service_areas; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_areas (
    id uuid NOT NULL,
    postal_codes text[] NOT NULL,
    description text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    service_id uuid
);


--
-- Name: service_at_locations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_at_locations (
    id uuid NOT NULL,
    description text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    service_id uuid
);


--
-- Name: service_languages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_languages (
    id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    language_id uuid,
    service_id uuid
);


--
-- Name: service_taxonomy; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_taxonomy (
    id uuid NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    service_id uuid,
    taxonomy_id uuid
);


--
-- Name: service_taxonomy_specific_attributes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_taxonomy_specific_attributes (
    id uuid NOT NULL,
    "values" jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    attribute_id uuid,
    service_id uuid
);


--
-- Name: services; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.services (
    id uuid NOT NULL,
    name text NOT NULL,
    description text,
    url text,
    email text,
    interpretation_services text,
    fees text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    organization_id uuid NOT NULL,
    additional_info text,
    who_does_it_serve json,
    ages_served json,
    name_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, name)) STORED,
    description_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, description)) STORED
);


--
-- Name: services_at_locations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.services_at_locations (
    id uuid NOT NULL,
    description text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    location_id uuid,
    service_id uuid
);


--
-- Name: streetviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.streetviews (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    location_id uuid NOT NULL,
    pano_id character varying(128),
    lat numeric(10,7),
    lng numeric(10,7),
    heading numeric(5,2),
    pitch numeric(5,2),
    fov smallint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: taxonomies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.taxonomies (
    id uuid NOT NULL,
    name text NOT NULL,
    parent_name text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    parent_id uuid,
    name_vector tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, name)) STORED
);


--
-- Name: taxonomy_specific_attributes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.taxonomy_specific_attributes (
    id uuid NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    taxonomy_id uuid
);


--
-- Name: vw_orgs_accommodations; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_accommodations AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE ((txs.parent_name = 'Shelter'::text) OR (txs.name = 'Shelter'::text))
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: vw_orgs_clothing; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_clothing AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE ((txs.parent_name = 'Clothing'::text) OR (txs.name = 'Clothing'::text))
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: vw_orgs_food; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_food AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE ((txs.parent_name = 'Food'::text) OR (txs.name = 'Food'::text))
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: vw_orgs_health; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_health AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE (txs.name = 'Health'::text)
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: vw_orgs_other_services; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_other_services AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE ((txs.parent_name = 'Other service'::text) OR (txs.name = 'Other service'::text))
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: vw_orgs_personal_care; Type: MATERIALIZED VIEW; Schema: public; Owner: -
--

CREATE MATERIALIZED VIEW public.vw_orgs_personal_care AS
 SELECT o.name AS organization_name,
    pa.address_1,
    s.name AS service_name,
    txs.parent_name AS category_parent_name,
    txs.name AS subcategory_name,
    txs.parent_id AS taxonomy_parent_id,
    s.id AS service_id,
    s.description AS service_description,
    o.id,
    o.description AS organization_description,
    o.email AS organization_email,
    o.url AS organization_url,
    o.created_at AS org_created_at,
    o.updated_at AS org_updated_at,
    s.url AS service_url,
    s.email AS service_email,
    s.interpretation_services,
    s.fees,
    s.created_at AS srv_created_at,
    s.updated_at AS srv_updated_at,
    s.additional_info,
    l.id AS location_id,
    l.name AS location_name,
    l."position",
    pa.id AS physical_location_id,
    pa.city,
    pa.postal_code,
    pa.state_province,
    pa.country
   FROM (((((public.organizations o
     JOIN public.services s ON ((o.id = s.organization_id)))
     JOIN public.locations l ON ((o.id = l.organization_id)))
     JOIN public.physical_addresses pa ON ((l.id = pa.location_id)))
     JOIN public.service_taxonomy st ON ((s.id = st.service_id)))
     JOIN public.taxonomies txs ON ((st.taxonomy_id = txs.id)))
  WHERE ((txs.parent_name = 'Personal Care'::text) OR (txs.name = 'Personal Care'::text))
  ORDER BY o.name
  WITH NO DATA;


--
-- Name: website_data; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.website_data (
    slug text NOT NULL,
    data text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    location_id uuid
);


--
-- Name: comment_likes id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_likes ALTER COLUMN id SET DEFAULT nextval('public.comment_likes_id_seq'::regclass);


--
-- Name: redirects old_slug; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirects ALTER COLUMN old_slug SET DEFAULT nextval('public.redirects_old_slug_seq'::regclass);


--
-- Name: SequelizeMeta SequelizeMeta_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SequelizeMeta"
    ADD CONSTRAINT "SequelizeMeta_pkey" PRIMARY KEY (name);


--
-- Name: accessibility_for_disabilities accessibility_for_disabilities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accessibility_for_disabilities
    ADD CONSTRAINT accessibility_for_disabilities_pkey PRIMARY KEY (id);


--
-- Name: account_emailaddress account_emailaddress_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailaddress
    ADD CONSTRAINT account_emailaddress_pkey PRIMARY KEY (id);


--
-- Name: account_emailaddress account_emailaddress_user_id_email_987c8728_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailaddress
    ADD CONSTRAINT account_emailaddress_user_id_email_987c8728_uniq UNIQUE (user_id, email);


--
-- Name: account_emailconfirmation account_emailconfirmation_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailconfirmation
    ADD CONSTRAINT account_emailconfirmation_key_key UNIQUE (key);


--
-- Name: account_emailconfirmation account_emailconfirmation_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailconfirmation
    ADD CONSTRAINT account_emailconfirmation_pkey PRIMARY KEY (id);


--
-- Name: accounts_customuser_groups accounts_customuser_groups_customuser_id_group_id_c074bdcb_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_groups
    ADD CONSTRAINT accounts_customuser_groups_customuser_id_group_id_c074bdcb_uniq UNIQUE (customuser_id, group_id);


--
-- Name: accounts_customuser_groups accounts_customuser_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_groups
    ADD CONSTRAINT accounts_customuser_groups_pkey PRIMARY KEY (id);


--
-- Name: accounts_customuser accounts_customuser_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser
    ADD CONSTRAINT accounts_customuser_pkey PRIMARY KEY (id);


--
-- Name: accounts_customuser_user_permissions accounts_customuser_user_customuser_id_permission_9632a709_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_user_permissions
    ADD CONSTRAINT accounts_customuser_user_customuser_id_permission_9632a709_uniq UNIQUE (customuser_id, permission_id);


--
-- Name: accounts_customuser_user_permissions accounts_customuser_user_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_user_permissions
    ADD CONSTRAINT accounts_customuser_user_permissions_pkey PRIMARY KEY (id);


--
-- Name: accounts_customuser accounts_customuser_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser
    ADD CONSTRAINT accounts_customuser_username_key UNIQUE (username);


--
-- Name: auth_group auth_group_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group
    ADD CONSTRAINT auth_group_name_key UNIQUE (name);


--
-- Name: auth_group_permissions auth_group_permissions_group_id_permission_id_0cd325b0_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_group_id_permission_id_0cd325b0_uniq UNIQUE (group_id, permission_id);


--
-- Name: auth_group_permissions auth_group_permissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_pkey PRIMARY KEY (id);


--
-- Name: auth_group auth_group_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group
    ADD CONSTRAINT auth_group_pkey PRIMARY KEY (id);


--
-- Name: auth_permission auth_permission_content_type_id_codename_01ab375a_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_content_type_id_codename_01ab375a_uniq UNIQUE (content_type_id, codename);


--
-- Name: auth_permission auth_permission_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_pkey PRIMARY KEY (id);


--
-- Name: comment_likes comment_likes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_likes
    ADD CONSTRAINT comment_likes_pkey PRIMARY KEY (id);


--
-- Name: comments comments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT comments_pkey PRIMARY KEY (id);


--
-- Name: django_admin_log django_admin_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_pkey PRIMARY KEY (id);


--
-- Name: django_content_type django_content_type_app_label_model_76bd3d3b_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_content_type
    ADD CONSTRAINT django_content_type_app_label_model_76bd3d3b_uniq UNIQUE (app_label, model);


--
-- Name: django_content_type django_content_type_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_content_type
    ADD CONSTRAINT django_content_type_pkey PRIMARY KEY (id);


--
-- Name: django_migrations django_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_migrations
    ADD CONSTRAINT django_migrations_pkey PRIMARY KEY (id);


--
-- Name: django_session django_session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_session
    ADD CONSTRAINT django_session_pkey PRIMARY KEY (session_key);


--
-- Name: documents_infos documents_infos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.documents_infos
    ADD CONSTRAINT documents_infos_pkey PRIMARY KEY (id);


--
-- Name: eligibility eligibility_parameter_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility
    ADD CONSTRAINT eligibility_parameter_id_service_id_key UNIQUE (parameter_id, service_id);


--
-- Name: eligibility_parameters eligibility_parameters_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility_parameters
    ADD CONSTRAINT eligibility_parameters_name_key UNIQUE (name);


--
-- Name: eligibility_parameters eligibility_parameters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility_parameters
    ADD CONSTRAINT eligibility_parameters_pkey PRIMARY KEY (id);


--
-- Name: eligibility eligibility_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility
    ADD CONSTRAINT eligibility_pkey PRIMARY KEY (id);


--
-- Name: error_reports error_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.error_reports
    ADD CONSTRAINT error_reports_pkey PRIMARY KEY (id);


--
-- Name: event_related_info event_related_info_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_related_info
    ADD CONSTRAINT event_related_info_pkey PRIMARY KEY (id);


--
-- Name: languages languages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.languages
    ADD CONSTRAINT languages_pkey PRIMARY KEY (id);


--
-- Name: location_comment_highlights location_comment_highlights_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_comment_highlights
    ADD CONSTRAINT location_comment_highlights_pkey PRIMARY KEY (id);


--
-- Name: location_languages location_languages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_languages
    ADD CONSTRAINT location_languages_pkey PRIMARY KEY (language_id, location_id);


--
-- Name: location_photos location_photos_location_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_photos
    ADD CONSTRAINT location_photos_location_id_key UNIQUE (location_id);


--
-- Name: location_photos location_photos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_photos
    ADD CONSTRAINT location_photos_pkey PRIMARY KEY (id);


--
-- Name: location_slug_redirects location_slug_redirects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_slug_redirects
    ADD CONSTRAINT location_slug_redirects_pkey PRIMARY KEY (slug);


--
-- Name: location_suggestions location_suggestions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_suggestions
    ADD CONSTRAINT location_suggestions_pkey PRIMARY KEY (id);


--
-- Name: locations locations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.locations
    ADD CONSTRAINT locations_pkey PRIMARY KEY (id);


--
-- Name: metadata metadata_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.metadata
    ADD CONSTRAINT metadata_pkey PRIMARY KEY (id);


--
-- Name: nyc_neighborhood_geometries nyc_neighborhood_geometries_neighborhood_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.nyc_neighborhood_geometries
    ADD CONSTRAINT nyc_neighborhood_geometries_neighborhood_unique UNIQUE (neighborhood);


--
-- Name: nyc_neighborhoods nyc_neighborhoods_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.nyc_neighborhoods
    ADD CONSTRAINT nyc_neighborhoods_pkey PRIMARY KEY (zip_code);


--
-- Name: openai_rate_limit_state openai_rate_limit_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.openai_rate_limit_state
    ADD CONSTRAINT openai_rate_limit_state_pkey PRIMARY KEY (key);


--
-- Name: organizations organizations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


--
-- Name: payments_accepted payments_accepted_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments_accepted
    ADD CONSTRAINT payments_accepted_pkey PRIMARY KEY (id);


--
-- Name: phones phones_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.phones
    ADD CONSTRAINT phones_pkey PRIMARY KEY (id);


--
-- Name: physical_addresses physical_addresses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.physical_addresses
    ADD CONSTRAINT physical_addresses_pkey PRIMARY KEY (id);


--
-- Name: redirects redirects_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirects
    ADD CONSTRAINT redirects_pk PRIMARY KEY (old_slug);


--
-- Name: redirects redirects_pk2; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.redirects
    ADD CONSTRAINT redirects_pk2 UNIQUE (old_slug);


--
-- Name: regular_schedules regular_schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regular_schedules
    ADD CONSTRAINT regular_schedules_pkey PRIMARY KEY (id);


--
-- Name: required_documents required_documents_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.required_documents
    ADD CONSTRAINT required_documents_pkey PRIMARY KEY (id);


--
-- Name: service_areas service_areas_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_areas
    ADD CONSTRAINT service_areas_pkey PRIMARY KEY (id);


--
-- Name: service_at_locations service_at_locations_location_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_at_locations
    ADD CONSTRAINT service_at_locations_location_id_service_id_key UNIQUE (location_id, service_id);


--
-- Name: service_at_locations service_at_locations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_at_locations
    ADD CONSTRAINT service_at_locations_pkey PRIMARY KEY (id);


--
-- Name: service_languages service_languages_language_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_languages
    ADD CONSTRAINT service_languages_language_id_service_id_key UNIQUE (language_id, service_id);


--
-- Name: service_languages service_languages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_languages
    ADD CONSTRAINT service_languages_pkey PRIMARY KEY (id);


--
-- Name: service_taxonomy service_taxonomy_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy
    ADD CONSTRAINT service_taxonomy_pkey PRIMARY KEY (id);


--
-- Name: service_taxonomy service_taxonomy_service_id_taxonomy_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy
    ADD CONSTRAINT service_taxonomy_service_id_taxonomy_id_key UNIQUE (service_id, taxonomy_id);


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attribute_attribute_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy_specific_attributes
    ADD CONSTRAINT service_taxonomy_specific_attribute_attribute_id_service_id_key UNIQUE (attribute_id, service_id);


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attributes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy_specific_attributes
    ADD CONSTRAINT service_taxonomy_specific_attributes_pkey PRIMARY KEY (id);


--
-- Name: services_at_locations services_at_locations_location_id_service_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services_at_locations
    ADD CONSTRAINT services_at_locations_location_id_service_id_key UNIQUE (location_id, service_id);


--
-- Name: services_at_locations services_at_locations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services_at_locations
    ADD CONSTRAINT services_at_locations_pkey PRIMARY KEY (id);


--
-- Name: services services_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services
    ADD CONSTRAINT services_pkey PRIMARY KEY (id);


--
-- Name: streetviews streetviews_location_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.streetviews
    ADD CONSTRAINT streetviews_location_id_key UNIQUE (location_id);


--
-- Name: streetviews streetviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.streetviews
    ADD CONSTRAINT streetviews_pkey PRIMARY KEY (id);


--
-- Name: taxonomies taxonomies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxonomies
    ADD CONSTRAINT taxonomies_pkey PRIMARY KEY (id);


--
-- Name: taxonomy_specific_attributes taxonomy_specific_attributes_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxonomy_specific_attributes
    ADD CONSTRAINT taxonomy_specific_attributes_name_key UNIQUE (name);


--
-- Name: taxonomy_specific_attributes taxonomy_specific_attributes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxonomy_specific_attributes
    ADD CONSTRAINT taxonomy_specific_attributes_pkey PRIMARY KEY (id);


--
-- Name: website_data website_slug_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_data
    ADD CONSTRAINT website_slug_pk PRIMARY KEY (slug);


--
-- Name: account_emailaddress_upper; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX account_emailaddress_upper ON public.account_emailaddress USING btree (upper((email)::text));


--
-- Name: account_emailaddress_user_id_2c513194; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX account_emailaddress_user_id_2c513194 ON public.account_emailaddress USING btree (user_id);


--
-- Name: account_emailconfirmation_email_address_id_5b7f8c58; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX account_emailconfirmation_email_address_id_5b7f8c58 ON public.account_emailconfirmation USING btree (email_address_id);


--
-- Name: account_emailconfirmation_key_f43612bd_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX account_emailconfirmation_key_f43612bd_like ON public.account_emailconfirmation USING btree (key varchar_pattern_ops);


--
-- Name: accounts_customuser_groups_customuser_id_bc55088e; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_customuser_groups_customuser_id_bc55088e ON public.accounts_customuser_groups USING btree (customuser_id);


--
-- Name: accounts_customuser_groups_group_id_86ba5f9e; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_customuser_groups_group_id_86ba5f9e ON public.accounts_customuser_groups USING btree (group_id);


--
-- Name: accounts_customuser_user_permissions_customuser_id_0deaefae; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_customuser_user_permissions_customuser_id_0deaefae ON public.accounts_customuser_user_permissions USING btree (customuser_id);


--
-- Name: accounts_customuser_user_permissions_permission_id_aea3d0e5; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_customuser_user_permissions_permission_id_aea3d0e5 ON public.accounts_customuser_user_permissions USING btree (permission_id);


--
-- Name: accounts_customuser_username_722f3555_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX accounts_customuser_username_722f3555_like ON public.accounts_customuser USING btree (username varchar_pattern_ops);


--
-- Name: auth_group_name_a6ea08ec_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_name_a6ea08ec_like ON public.auth_group USING btree (name varchar_pattern_ops);


--
-- Name: auth_group_permissions_group_id_b120cbf9; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_permissions_group_id_b120cbf9 ON public.auth_group_permissions USING btree (group_id);


--
-- Name: auth_group_permissions_permission_id_84c5c92e; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_group_permissions_permission_id_84c5c92e ON public.auth_group_permissions USING btree (permission_id);


--
-- Name: auth_permission_content_type_id_2f476e4b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_permission_content_type_id_2f476e4b ON public.auth_permission USING btree (content_type_id);


--
-- Name: django_admin_log_content_type_id_c4bce8eb; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_admin_log_content_type_id_c4bce8eb ON public.django_admin_log USING btree (content_type_id);


--
-- Name: django_admin_log_user_id_c564eba6; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_admin_log_user_id_c564eba6 ON public.django_admin_log USING btree (user_id);


--
-- Name: django_session_expire_date_a5c62663; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_session_expire_date_a5c62663 ON public.django_session USING btree (expire_date);


--
-- Name: django_session_session_key_c0390e0f_like; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX django_session_session_key_c0390e0f_like ON public.django_session USING btree (session_key varchar_pattern_ops);


--
-- Name: event_related_info_event_service_id_location_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX event_related_info_event_service_id_location_id ON public.event_related_info USING btree (event, service_id, location_id);


--
-- Name: locations_name_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX locations_name_vector ON public.locations USING gin (name_vector);


--
-- Name: locations_slug; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX locations_slug ON public.locations USING btree (slug);


--
-- Name: metadata_created_at_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX metadata_created_at_id ON public.metadata USING btree (created_at, id);


--
-- Name: metadata_holiday_service_rv_lad_desc_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX metadata_holiday_service_rv_lad_desc_idx ON public.metadata USING btree (replacement_value, last_action_date DESC) WHERE ((resource_table = 'holiday_schedules'::text) AND (field_name = 'service_id'::text));


--
-- Name: metadata_resource_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX metadata_resource_id ON public.metadata USING btree (resource_id);


--
-- Name: metadata_resource_table; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX metadata_resource_table ON public.metadata USING btree (resource_table);


--
-- Name: metadata_service_link_last_action_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX metadata_service_link_last_action_date ON public.metadata USING btree (resource_table, COALESCE(replacement_value, previous_value), last_action_date) WHERE (field_name = 'service_id'::text);


--
-- Name: nyc_districts_geometry_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX nyc_districts_geometry_index ON public.nyc_districts USING gist (geometry);


--
-- Name: nyc_neighborhood_geometries_index; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX nyc_neighborhood_geometries_index ON public.nyc_neighborhood_geometries USING gist (geometry);


--
-- Name: organizations_name_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX organizations_name_vector ON public.organizations USING gin (name_vector);


--
-- Name: services_description_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX services_description_vector ON public.services USING gin (description_vector);


--
-- Name: services_name_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX services_name_vector ON public.services USING gin (name_vector);


--
-- Name: taxonomies_name_vector; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX taxonomies_name_vector ON public.taxonomies USING gin (name_vector);


--
-- Name: unique_verified_email; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX unique_verified_email ON public.account_emailaddress USING btree (email) WHERE verified;


--
-- Name: accessibility_for_disabilities accessibility_for_disabilities_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER accessibility_for_disabilities_insert_trigger AFTER INSERT ON public.accessibility_for_disabilities FOR EACH ROW EXECUTE FUNCTION public.handle_accessibility_for_disabilities_insert_update_trigger();


--
-- Name: accessibility_for_disabilities accessibility_for_disabilities_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER accessibility_for_disabilities_update_trigger AFTER UPDATE ON public.accessibility_for_disabilities FOR EACH ROW EXECUTE FUNCTION public.handle_accessibility_for_disabilities_insert_update_trigger();


--
-- Name: locations delete_slug_on_location_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER delete_slug_on_location_delete BEFORE DELETE ON public.locations FOR EACH ROW EXECUTE FUNCTION public.do_delete_slug_on_location_delete();


--
-- Name: documents_infos documents_infos_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER documents_infos_insert_trigger AFTER INSERT ON public.documents_infos FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: documents_infos documents_infos_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER documents_infos_update_trigger AFTER UPDATE ON public.documents_infos FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: eligibility eligibility_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER eligibility_insert_trigger AFTER INSERT ON public.eligibility FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: eligibility eligibility_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER eligibility_update_trigger AFTER UPDATE ON public.eligibility FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: event_related_info event_related_info_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER event_related_info_insert_trigger AFTER INSERT ON public.event_related_info FOR EACH ROW EXECUTE FUNCTION public.handle_event_related_info_insert_update_trigger();


--
-- Name: event_related_info event_related_info_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER event_related_info_update_trigger AFTER UPDATE ON public.event_related_info FOR EACH ROW EXECUTE FUNCTION public.handle_event_related_info_insert_update_trigger();


--
-- Name: holiday_schedules holiday_schedules_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER holiday_schedules_insert_trigger AFTER INSERT ON public.holiday_schedules FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: holiday_schedules holiday_schedules_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER holiday_schedules_update_trigger AFTER UPDATE ON public.holiday_schedules FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: locations init_slug_on_location_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER init_slug_on_location_insert AFTER INSERT ON public.locations FOR EACH ROW EXECUTE FUNCTION public.do_init_slug_on_location_insert();


--
-- Name: organizations init_slug_on_organization_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER init_slug_on_organization_update AFTER UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.do_init_slug_on_organization_update();


--
-- Name: physical_addresses init_slug_on_physical_addresses_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER init_slug_on_physical_addresses_insert AFTER INSERT ON public.physical_addresses FOR EACH ROW EXECUTE FUNCTION public.do_init_slug_on_physical_addresses_insert();


--
-- Name: physical_addresses init_slug_on_physical_addresses_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER init_slug_on_physical_addresses_update AFTER UPDATE ON public.physical_addresses FOR EACH ROW EXECUTE FUNCTION public.do_init_slug_on_physical_addresses_update();


--
-- Name: locations insert_into_location_slug_redirects_on_locations_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER insert_into_location_slug_redirects_on_locations_update AFTER UPDATE ON public.locations FOR EACH ROW EXECUTE FUNCTION public.do_insert_into_location_slug_redirects_on_locations_update();


--
-- Name: locations locations_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER locations_insert_trigger BEFORE INSERT ON public.locations FOR EACH ROW EXECUTE FUNCTION public.handle_locations_insert_trigger();


--
-- Name: locations locations_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER locations_update_trigger AFTER UPDATE ON public.locations FOR EACH ROW EXECUTE FUNCTION public.handle_locations_update_trigger();


--
-- Name: phones phones_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER phones_insert_trigger AFTER INSERT ON public.phones FOR EACH ROW EXECUTE FUNCTION public.handle_phones_insert_update_trigger();


--
-- Name: phones phones_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER phones_update_trigger AFTER UPDATE ON public.phones FOR EACH ROW EXECUTE FUNCTION public.handle_phones_insert_update_trigger();


--
-- Name: required_documents required_documents_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER required_documents_insert_trigger AFTER INSERT ON public.required_documents FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: required_documents required_documents_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER required_documents_update_trigger AFTER UPDATE ON public.required_documents FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_areas service_areas_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_areas_insert_trigger AFTER INSERT ON public.service_areas FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_areas service_areas_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_areas_update_trigger AFTER UPDATE ON public.service_areas FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_at_locations service_at_locations_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_at_locations_insert_trigger AFTER INSERT ON public.service_at_locations FOR EACH ROW EXECUTE FUNCTION public.handle_service_at_locations_insert_update_trigger();


--
-- Name: service_at_locations service_at_locations_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_at_locations_update_trigger AFTER UPDATE ON public.service_at_locations FOR EACH ROW EXECUTE FUNCTION public.handle_service_at_locations_insert_update_trigger();


--
-- Name: service_languages service_languages_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_languages_insert_trigger AFTER INSERT ON public.service_languages FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_languages service_languages_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_languages_update_trigger AFTER UPDATE ON public.service_languages FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attributes_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_taxonomy_specific_attributes_insert_trigger AFTER INSERT ON public.service_taxonomy_specific_attributes FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attributes_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_taxonomy_specific_attributes_update_trigger AFTER UPDATE ON public.service_taxonomy_specific_attributes FOR EACH ROW EXECUTE FUNCTION public.handle_everything_with_service_id_insert_update_trigger();


--
-- Name: services services_insert_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER services_insert_trigger AFTER INSERT ON public.services FOR EACH ROW EXECUTE FUNCTION public.handle_services_insert_update_trigger();


--
-- Name: services services_update_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER services_update_trigger AFTER UPDATE ON public.services FOR EACH ROW EXECUTE FUNCTION public.handle_services_insert_update_trigger();


--
-- Name: accessibility_for_disabilities accessibility_for_disabilities_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accessibility_for_disabilities
    ADD CONSTRAINT accessibility_for_disabilities_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: account_emailaddress account_emailaddress_user_id_2c513194_fk_accounts_customuser_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailaddress
    ADD CONSTRAINT account_emailaddress_user_id_2c513194_fk_accounts_customuser_id FOREIGN KEY (user_id) REFERENCES public.accounts_customuser(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: account_emailconfirmation account_emailconfirm_email_address_id_5b7f8c58_fk_account_e; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_emailconfirmation
    ADD CONSTRAINT account_emailconfirm_email_address_id_5b7f8c58_fk_account_e FOREIGN KEY (email_address_id) REFERENCES public.account_emailaddress(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: accounts_customuser_user_permissions accounts_customuser__customuser_id_0deaefae_fk_accounts_; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_user_permissions
    ADD CONSTRAINT accounts_customuser__customuser_id_0deaefae_fk_accounts_ FOREIGN KEY (customuser_id) REFERENCES public.accounts_customuser(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: accounts_customuser_groups accounts_customuser__customuser_id_bc55088e_fk_accounts_; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_groups
    ADD CONSTRAINT accounts_customuser__customuser_id_bc55088e_fk_accounts_ FOREIGN KEY (customuser_id) REFERENCES public.accounts_customuser(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: accounts_customuser_user_permissions accounts_customuser__permission_id_aea3d0e5_fk_auth_perm; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_user_permissions
    ADD CONSTRAINT accounts_customuser__permission_id_aea3d0e5_fk_auth_perm FOREIGN KEY (permission_id) REFERENCES public.auth_permission(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: accounts_customuser_groups accounts_customuser_groups_group_id_86ba5f9e_fk_auth_group_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.accounts_customuser_groups
    ADD CONSTRAINT accounts_customuser_groups_group_id_86ba5f9e_fk_auth_group_id FOREIGN KEY (group_id) REFERENCES public.auth_group(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: auth_group_permissions auth_group_permissio_permission_id_84c5c92e_fk_auth_perm; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissio_permission_id_84c5c92e_fk_auth_perm FOREIGN KEY (permission_id) REFERENCES public.auth_permission(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: auth_group_permissions auth_group_permissions_group_id_b120cbf9_fk_auth_group_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_group_permissions
    ADD CONSTRAINT auth_group_permissions_group_id_b120cbf9_fk_auth_group_id FOREIGN KEY (group_id) REFERENCES public.auth_group(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: auth_permission auth_permission_content_type_id_2f476e4b_fk_django_co; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_permission
    ADD CONSTRAINT auth_permission_content_type_id_2f476e4b_fk_django_co FOREIGN KEY (content_type_id) REFERENCES public.django_content_type(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: comment_likes comment_likes_comment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comment_likes
    ADD CONSTRAINT comment_likes_comment_id_fkey FOREIGN KEY (comment_id) REFERENCES public.comments(id);


--
-- Name: comments comments_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT comments_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: comments comments_service_at_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.comments
    ADD CONSTRAINT comments_service_at_location_id_fkey FOREIGN KEY (service_at_location_id) REFERENCES public.service_at_locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: django_admin_log django_admin_log_content_type_id_c4bce8eb_fk_django_co; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_content_type_id_c4bce8eb_fk_django_co FOREIGN KEY (content_type_id) REFERENCES public.django_content_type(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: django_admin_log django_admin_log_user_id_c564eba6_fk_accounts_customuser_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.django_admin_log
    ADD CONSTRAINT django_admin_log_user_id_c564eba6_fk_accounts_customuser_id FOREIGN KEY (user_id) REFERENCES public.accounts_customuser(id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: documents_infos documents_infos_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.documents_infos
    ADD CONSTRAINT documents_infos_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: eligibility eligibility_parameter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility
    ADD CONSTRAINT eligibility_parameter_id_fkey FOREIGN KEY (parameter_id) REFERENCES public.eligibility_parameters(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: eligibility eligibility_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.eligibility
    ADD CONSTRAINT eligibility_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: error_reports error_reports_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.error_reports
    ADD CONSTRAINT error_reports_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: event_related_info event_related_info_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_related_info
    ADD CONSTRAINT event_related_info_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: event_related_info event_related_info_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_related_info
    ADD CONSTRAINT event_related_info_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: location_comment_highlights location_comment_highlights_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_comment_highlights
    ADD CONSTRAINT location_comment_highlights_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE;


--
-- Name: location_languages location_languages_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_languages
    ADD CONSTRAINT location_languages_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: location_photos location_photos_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_photos
    ADD CONSTRAINT location_photos_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON DELETE CASCADE;


--
-- Name: location_slug_redirects location_slug_redirects_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.location_slug_redirects
    ADD CONSTRAINT location_slug_redirects_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id);


--
-- Name: locations locations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.locations
    ADD CONSTRAINT locations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: payments_accepted payments_accepted_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments_accepted
    ADD CONSTRAINT payments_accepted_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: phones phones_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.phones
    ADD CONSTRAINT phones_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: phones phones_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.phones
    ADD CONSTRAINT phones_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: phones phones_service_at_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.phones
    ADD CONSTRAINT phones_service_at_location_id_fkey FOREIGN KEY (service_at_location_id) REFERENCES public.service_at_locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: phones phones_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.phones
    ADD CONSTRAINT phones_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: physical_addresses physical_addresses_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.physical_addresses
    ADD CONSTRAINT physical_addresses_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: physical_addresses physical_addresses_location_suggestion_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.physical_addresses
    ADD CONSTRAINT physical_addresses_location_suggestion_id_fkey FOREIGN KEY (location_suggestion_id) REFERENCES public.location_suggestions(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: regular_schedules regular_schedules_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regular_schedules
    ADD CONSTRAINT regular_schedules_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: regular_schedules regular_schedules_service_at_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regular_schedules
    ADD CONSTRAINT regular_schedules_service_at_location_id_fkey FOREIGN KEY (service_at_location_id) REFERENCES public.service_at_locations(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: regular_schedules regular_schedules_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regular_schedules
    ADD CONSTRAINT regular_schedules_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: required_documents required_documents_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.required_documents
    ADD CONSTRAINT required_documents_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: service_areas service_areas_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_areas
    ADD CONSTRAINT service_areas_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: service_at_locations service_at_locations_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_at_locations
    ADD CONSTRAINT service_at_locations_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: service_at_locations service_at_locations_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_at_locations
    ADD CONSTRAINT service_at_locations_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: service_languages service_languages_language_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_languages
    ADD CONSTRAINT service_languages_language_id_fkey FOREIGN KEY (language_id) REFERENCES public.languages(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: service_languages service_languages_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_languages
    ADD CONSTRAINT service_languages_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: service_taxonomy service_taxonomy_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy
    ADD CONSTRAINT service_taxonomy_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attributes_attribute_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy_specific_attributes
    ADD CONSTRAINT service_taxonomy_specific_attributes_attribute_id_fkey FOREIGN KEY (attribute_id) REFERENCES public.taxonomy_specific_attributes(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: service_taxonomy_specific_attributes service_taxonomy_specific_attributes_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy_specific_attributes
    ADD CONSTRAINT service_taxonomy_specific_attributes_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: service_taxonomy service_taxonomy_taxonomy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_taxonomy
    ADD CONSTRAINT service_taxonomy_taxonomy_id_fkey FOREIGN KEY (taxonomy_id) REFERENCES public.taxonomies(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: services services_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services
    ADD CONSTRAINT services_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON UPDATE CASCADE ON DELETE CASCADE;


--
-- Name: streetviews streetviews_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.streetviews
    ADD CONSTRAINT streetviews_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON DELETE CASCADE;


--
-- Name: taxonomies taxonomies_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxonomies
    ADD CONSTRAINT taxonomies_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.taxonomies(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: taxonomy_specific_attributes taxonomy_specific_attributes_taxonomy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxonomy_specific_attributes
    ADD CONSTRAINT taxonomy_specific_attributes_taxonomy_id_fkey FOREIGN KEY (taxonomy_id) REFERENCES public.taxonomies(id) ON UPDATE CASCADE ON DELETE SET NULL;


--
-- Name: website_data website_data_locations_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.website_data
    ADD CONSTRAINT website_data_locations_id_fk FOREIGN KEY (location_id) REFERENCES public.locations(id);


--
-- PostgreSQL database dump complete
--


