/**
 * Agent action: read the RC with the HFC_RC_Extraction prompt template and write the
 * vehicle details to the loan application (Opportunity).
 */
public with sharing class HFC_ExtractRcDetailsAction {

    public class Request {
        @InvocableVariable(label='Opportunity Id' description='Id of the loan application returned by the PAN verification.' required=true)
        public String opportunityId;
        @InvocableVariable(label='Content Document Id' description='Optional Id of the uploaded RC file (ContentDocument). Leave blank to use the newest unfiled document on the loan application.')
        public String contentDocumentId;
    }

    public class Response {
        @InvocableVariable(label='Success' description='True when the RC was read and is an eligible vehicle document.')
        public Boolean success;
        @InvocableVariable(label='Is Eligible' description='True when the document is an eligible vehicle registration document.')
        public Boolean isEligible;
        @InvocableVariable(label='Owner Name' description='Owner name exactly as on the RC.')
        public String ownerName;
        @InvocableVariable(label='Registration Number' description='Registration number exactly as on the RC.')
        public String registrationNumber;
        @InvocableVariable(label='Vehicle Make' description='Vehicle make exactly as on the RC.')
        public String vehicleMake;
        @InvocableVariable(label='Vehicle Model' description='Vehicle model exactly as on the RC.')
        public String vehicleModel;
        @InvocableVariable(label='Chassis Number' description='Chassis number exactly as on the RC.')
        public String chassisNumber;
        @InvocableVariable(label='Engine Number' description='Engine number exactly as on the RC.')
        public String engineNumber;
        @InvocableVariable(label='Manufacture Year' description='Manufacture year exactly as on the RC.')
        public String manufactureYear;
        @InvocableVariable(label='Manufacture Month' description='Manufacture month exactly as on the RC.')
        public String manufactureMonth;
        @InvocableVariable(label='Checklist Status' description='Document checklist status after this step.')
        public String checklistStatus;
        @InvocableVariable(label='Message' description='Summary of the result to relay to the user.')
        public String message;
    }

    @InvocableMethod(label='HFC: Extract RC Details'
        description='Reads the uploaded vehicle Registration Certificate (RC), files it against the loan application and saves the vehicle details on the Opportunity.'
        category='HFC Document Collection')
    public static List<Response> extract(List<Request> requests) {
        List<Response> out = new List<Response>();
        for (Request req : requests) {
            Response r = new Response();
            r.success = false;
            r.isEligible = false;
            try {
                Opportunity opp = HFC_DocAgentService.load(Id.valueOf(req.opportunityId));
                Id docId = HFC_DocAgentService.resolveDocument(opp.Id, req.contentDocumentId);
                if (docId == null) {
                    r.message = 'No RC document was found on loan application ' + opp.Name + '. Please upload the RC and try again.';
                    out.add(r);
                    continue;
                }
                // Callout-like work (the prompt) must happen before any DML in this transaction.
                HFC_DocAgentService.RcDetails rc = HFC_DocAgentService.parseRc(HFC_DocAgentService.runRcPrompt(docId));

                HFC_DocAgentService.applyRc(opp, rc);
                update opp;
                if (rc.isEligible) {
                    HFC_DocAgentService.fileAs(docId, HFC_DocAgentService.RC_PREFIX, opp.PAN_Number__c);
                }

                r.isEligible = rc.isEligible;
                r.success = rc.isEligible;
                r.ownerName = rc.ownerName;
                r.registrationNumber = rc.registrationNumber;
                r.vehicleMake = rc.vehicleMake;
                r.vehicleModel = rc.vehicleModel;
                r.chassisNumber = rc.chassisNumber;
                r.engineNumber = rc.engineNumber;
                r.manufactureYear = rc.manufactureYear;
                r.manufactureMonth = rc.manufactureMonth;
                r.checklistStatus = opp.Document_Checklist_Status__c;
                r.message = rc.isEligible
                    ? 'RC read and filed on ' + opp.Name + '. Vehicle details saved to the loan application.'
                    : 'This document is not an eligible vehicle registration document: ' + rc.eligibilityReason;
            } catch (Exception e) {
                r.message = 'Could not read the RC: ' + e.getMessage();
            }
            out.add(r);
        }
        return out;
    }
}
